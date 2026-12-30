//! Insert a native mention and record exactly the notifications shown in
//! the review. No caller-supplied Yjs update crosses this command boundary.
use affine_core::access_control::{DocAction, DomainCommand, WorkspaceAction};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{Postgres, Transaction, types::Json};
use y_octo::{Any, Doc, TextDeltaOp, TextInsert, Value as YValue};

use super::{
  CommentNotification, authorize_domain_after_storage_lock,
  comments::{self, Target},
  lock_permission_facts, lock_permission_generation, replies,
  reviewed_note::{self, Revision, stale},
};
use crate::runtime::{RuntimeError, RuntimeResult, backend_runtime::permission::PermissionAuthorizer};

fn denied() -> RuntimeError {
  RuntimeError::invalid_input("domain_permission_denied")
}
fn unsupported() -> RuntimeError {
  RuntimeError::invalid_input("mention_unavailable")
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Person {
  id: String,
  name: String,
}
#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Thread {
  id: String,
  #[serde(deserialize_with = "reviewed_note::timestamp")]
  updated_at: i64,
  author: Person,
  mode: String,
}
#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct PreviousMention {
  member: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  notification: Option<String>,
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(
  tag = "kind",
  rename_all = "camelCase",
  rename_all_fields = "camelCase",
  deny_unknown_fields
)]
enum Draft {
  Note {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    replace: Option<PreviousMention>,
    block_id: String,
    offset: u32,
    text: String,
    mode: String,
  },
  Comment {
    thread_id: Option<String>,
    snapshot: Value,
  },
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in super::super) struct Request {
  request_id: String,
  member_id: String,
  doc_title: String,
  draft: Draft,
}
#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in super::super) struct Review {
  workspace_id: String,
  account_id: String,
  doc_id: String,
  revision: Revision,
  permission_generation: String,
  request: Request,
  recipient: Person,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  replaced: Option<Person>,
  others: Vec<Person>,
  thread: Option<Thread>,
  published: bool,
  #[serde(deserialize_with = "reviewed_note::timestamp")]
  reviewed_at: i64,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub(in super::super) enum Operation {
  Review { request: Request },
  Apply { expected: Box<Review> },
}

fn attached(blocks: &y_octo::Map, id: &str) -> bool {
  let mut path = std::collections::BTreeMap::new();
  let mut root = None;
  for (key, value) in blocks.iter() {
    let YValue::Map(block) = value else { continue };
    if matches!(block.get("sys:flavour"),Some(YValue::Any(Any::String(f))) if f=="affine:page")
      && root.replace(key.clone()).is_some()
    {
      return false;
    }
    if let Some(YValue::Array(children)) = block.get("sys:children") {
      for child in children.iter() {
        if let YValue::Any(Any::String(child)) = child {
          path
            .entry(child)
            .and_modify(|parent| *parent = None)
            .or_insert_with(|| Some(key.clone()));
        }
      }
    }
  }
  let mut at = id;
  for _ in 0..=path.len() {
    if root.as_deref() == Some(at) {
      return true;
    }
    let Some(Some(parent)) = path.get(at) else { return false };
    at = parent;
  }
  false
}

fn prepare_note(bytes: &[u8], request: &Request) -> RuntimeResult<Vec<u8>> {
  let Draft::Note {
    block_id,
    offset,
    text,
    mode,
    replace,
  } = &request.draft
  else {
    return Err(unsupported());
  };
  let doc = Doc::try_from_binary_v1_with_limits(bytes, &y_octo::ReadLimits::default()).map_err(|_| unsupported())?;
  if doc.has_pending_updates() || !matches!(mode.as_str(), "page" | "edgeless") {
    return Err(unsupported());
  }
  let blocks = doc.get_or_create_map("blocks").map_err(|_| unsupported())?;
  let Some(YValue::Map(block)) = blocks.get(block_id) else {
    return Err(stale());
  };
  if !matches!(block.get("sys:flavour"),Some(YValue::Any(Any::String(f))) if matches!(f.as_str(),"affine:paragraph"|"affine:list"))
    || !matches!(block.get("sys:id"),Some(YValue::Any(Any::String(key))) if key==*block_id)
    || !attached(&blocks, block_id)
  {
    return Err(unsupported());
  }
  let Some(YValue::Text(mut body)) = block.get("prop:text") else {
    return Err(stale());
  };
  let offset = *offset as usize;
  if body.to_string() != *text || body.len() as usize != text.encode_utf16().count() {
    return Err(stale());
  }
  if offset > body.len() as usize
    || text
      .encode_utf16()
      .nth(offset)
      .is_some_and(|c| (0xdc00..=0xdfff).contains(&c))
  {
    return Err(unsupported());
  }
  let state = doc.get_state_vector();
  let mention = Any::Object(Box::new(
    [
      ("member".to_owned(), Any::String(request.member_id.clone())),
      ("notification".to_owned(), Any::String(request.request_id.clone())),
    ]
    .into_iter()
    .collect(),
  ));
  if let Some(previous) = replace {
    if previous.member == request.member_id {
      return Err(unsupported());
    }
    // A native mention occupies one space. Require the exact old attributes,
    // including the optional notification ID, even if the plain text matches.
    let mut at = 0;
    let mut found = false;
    for op in body.to_delta() {
      let TextDeltaOp::Insert {
        insert: TextInsert::Text(value),
        format,
      } = op
      else {
        return Err(unsupported());
      };
      if at == offset {
        let Some(attrs) = format else { return Err(stale()) };
        let Some(Any::Object(current)) = attrs.get("mention") else {
          return Err(stale());
        };
        if value != " "
          || ["latex", "reference", "footnote"]
            .iter()
            .any(|key| attrs.contains_key(*key))
          || current.len() != 1 + usize::from(previous.notification.is_some())
          || current.get("member") != Some(&Any::String(previous.member.clone()))
          || current.get("notification") != previous.notification.clone().map(Any::String).as_ref()
        {
          return Err(stale());
        }
        found = true;
        break;
      }
      at += value.encode_utf16().count();
      if at > offset {
        break;
      }
    }
    if !found {
      return Err(stale());
    }
    // Format only the mention. Keep the existing character and unrelated marks.
    body
      .format(
        offset as u64,
        1,
        [("mention".to_owned(), mention)].into_iter().collect(),
      )
      .map_err(|_| unsupported())?;
  } else {
    body
      .apply_delta(&[
        TextDeltaOp::Retain {
          retain: offset as u64,
          format: None,
        },
        TextDeltaOp::Insert {
          insert: TextInsert::Text(" ".into()),
          format: Some([("mention".to_owned(), mention)].into_iter().collect()),
        },
      ])
      .map_err(|_| unsupported())?;
  }
  doc.encode_state_as_update_v1(&state).map_err(|_| unsupported())
}

async fn note_delta(bytes: Vec<u8>, request: Request) -> RuntimeResult<Vec<u8>> {
  let slot = crate::doc::try_validation_slot().map_err(|_| unsupported())?;
  tokio::time::timeout(
    std::time::Duration::from_secs(3),
    crate::blocking::spawn(slot, move || prepare_note(&bytes, &request)),
  )
  .await
  .map_err(|_| unsupported())?
  .map_err(|_| unsupported())?
}

async fn person(tx: &mut Transaction<'_, Postgres>, id: &str, workspace: Option<&str>) -> RuntimeResult<Person> {
  // Match activePeople's visible label. An address or an empty name must
  // never travel back to a client as part of the approval.
  let name: String = sqlx::query_scalar(
    "SELECT regexp_replace(u.name, '@[^[:space:]]*', '', 'g') FROM users u WHERE u.id=$1 AND ($2::text IS NULL OR (u.registered AND NOT u.disabled AND EXISTS (
       SELECT 1 FROM workspace_members m WHERE m.workspace_id=$2 AND m.user_id=u.id AND m.state='active' AND m.role IN ('owner','admin','member')
    ))) FOR SHARE"
  ).bind(id).bind(workspace).fetch_optional(&mut **tx).await.map_err(|e|RuntimeError::database("load mention recipient",e))?.ok_or_else(denied)?;
  let name = name.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
  Ok(Person {
    id: id.into(),
    name: if name.is_empty() { id } else { name }.to_owned(),
  })
}

async fn thread(tx: &mut Transaction<'_, Postgres>, workspace: &str, doc: &str, id: &str) -> RuntimeResult<Thread> {
  let (user, updated, mode): (String, DateTime<Utc>, String) = sqlx::query_as(
    "SELECT user_id,updated_at,CASE WHEN content->>'mode'='edgeless' THEN 'edgeless' ELSE 'page' END
     FROM comments WHERE workspace_id=$1 AND doc_id=$2 AND id=$3 AND NOT resolved AND deleted_at IS NULL FOR UPDATE",
  )
  .bind(workspace)
  .bind(doc)
  .bind(id)
  .fetch_optional(&mut **tx)
  .await
  .map_err(|e| RuntimeError::database("review mention thread", e))?
  .ok_or_else(stale)?;
  Ok(Thread {
    id: id.into(),
    updated_at: updated.timestamp_millis(),
    mode,
    author: person(tx, &user, None).await?,
  })
}

pub(super) async fn execute(
  authorizer: &PermissionAuthorizer,
  tx: &mut Transaction<'_, Postgres>,
  embedding_schema_ready: bool,
  actor: &str,
  workspace: &str,
  doc: &str,
  operation: Operation,
) -> RuntimeResult<Value> {
  let (request, expected) = match operation {
    Operation::Review { request } => (request, None),
    Operation::Apply { expected } => (expected.request.clone(), Some(expected)),
  };
  if request.member_id == actor || uuid::Uuid::parse_str(&request.request_id).is_err() {
    return Err(denied());
  }
  let shared = reviewed_note::lock(tx, workspace, doc).await?;
  let commenting = matches!(&request.draft, Draft::Comment { .. });
  let command = match &request.draft {
    Draft::Note { .. } => DomainCommand::UpdateDoc { doc_id: doc.into() },
    Draft::Comment { thread_id: Some(_), .. } => DomainCommand::CreateReply { doc_id: doc.into() },
    Draft::Comment { thread_id: None, .. } => DomainCommand::CreateComment { doc_id: doc.into() },
  };
  authorize_domain_after_storage_lock(authorizer, tx, actor, workspace, Some(doc), &command).await?;
  for action in [WorkspaceAction::Sync, WorkspaceAction::UsersRead] {
    if !authorizer
      .authorize_workspace_action_in(tx, workspace, Some(actor), action)
      .await?
      .allowed
    {
      return Err(denied());
    }
  }
  lock_permission_facts(tx, &request.member_id, workspace, Some(doc)).await?;
  let recipient = person(tx, &request.member_id, Some(workspace)).await?;
  for user in [actor, request.member_id.as_str()] {
    if !authorizer
      .authorize_doc_action_in(tx, workspace, Some(user), doc, DocAction::Read)
      .await?
      .allowed
      || (commenting
        && !authorizer
          .authorize_doc_action_in(tx, workspace, Some(user), doc, DocAction::CommentsRead)
          .await?
          .allowed)
    {
      return Err(denied());
    }
  }
  let permission_generation = lock_permission_generation(tx, workspace, None).await?.to_string();
  let note = reviewed_note::load(tx, workspace, doc, shared, false).await?;
  if note.revision.trashed_at.is_some()
    || note
      .shared_title
      .as_ref()
      .is_some_and(|title| title != &request.doc_title)
  {
    return Err(stale());
  }
  let (blocked, published): (bool, bool) = sqlx::query_as(
    "SELECT EXISTS(SELECT 1 FROM workspace_pages WHERE workspace_id=$1 AND page_id=$2 AND blocked),
       EXISTS(SELECT 1 FROM workspace_pages WHERE workspace_id=$1 AND page_id=$2 AND published_at IS NOT NULL)
       OR EXISTS(SELECT 1 FROM doc_access_policies WHERE workspace_id=$1 AND doc_id=$2 AND visibility='public')",
  )
  .bind(workspace)
  .bind(doc)
  .fetch_one(&mut **tx)
  .await
  .map_err(|e| RuntimeError::database("read mention sharing state", e))?;
  if blocked {
    return Err(denied());
  }
  let mut others = Vec::new();
  let mut parent = None;
  let mut target = None;
  let mut delta = None;
  let mut replaced = None;
  match &request.draft {
    Draft::Note { replace, .. } => {
      let loaded = reviewed_note::current(tx, workspace, doc).await?;
      let update = note_delta(loaded.current.blob.clone(), request.clone()).await?;
      loaded.check_append(&update)?;
      if let Some(previous) = replace {
        replaced = Some(person(tx, &previous.member, Some(workspace)).await?);
      }
      delta = Some(update);
    }
    Draft::Comment { thread_id, .. } => {
      if let Some(id) = thread_id {
        parent = Some(thread(tx, workspace, doc, id).await?)
      }
      let thread_target = Target {
        workspace_id: workspace.into(),
        doc_id: doc.into(),
        id: thread_id.as_ref().unwrap_or(&request.request_id).clone(),
        user_id: parent
          .as_ref()
          .map_or_else(|| actor.to_owned(), |p| p.author.id.clone()),
      };
      let recipients = comments::notification_recipients(
        authorizer,
        tx,
        actor,
        &thread_target,
        parent.is_some(),
        std::slice::from_ref(&request.member_id),
        Some(51),
      )
      .await?;
      if !recipients.iter().any(|(id, _)| id == &request.member_id) {
        return Err(denied());
      }
      for (id, _) in recipients {
        if id != request.member_id {
          others.push(person(tx, &id, None).await?)
        }
      }
      target = Some(thread_target);
    }
  }
  let now = note.clock;
  let review = Review {
    workspace_id: workspace.into(),
    account_id: actor.into(),
    doc_id: doc.into(),
    revision: note.revision,
    permission_generation,
    request,
    recipient,
    replaced,
    others,
    thread: parent,
    published,
    reviewed_at: expected.as_ref().map_or(now, |e| e.reviewed_at),
  };
  let Some(expected) = expected else {
    return Ok(json!({"review":review,"sharedTitle":note.shared_title}));
  };
  if review != *expected || !matches!(now.checked_sub(review.reviewed_at), Some(0..=120000)) {
    return Err(stale());
  }
  let Request {
    request_id,
    member_id,
    doc_title,
    draft,
  } = review.request;
  // Match the native notification title limit without splitting a UTF-16 pair.
  let mut length = 0;
  let title: String = doc_title
    .trim()
    .chars()
    .take_while(|c| {
      length += c.len_utf16();
      length <= 255
    })
    .collect();
  match draft {
    Draft::Note { block_id, mode, .. } => {
      let body = json!({"workspaceId":workspace,"createdByUserId":actor,"doc":{"id":doc,"title":title,"mode":mode,"blockId":block_id}});
      let inserted=sqlx::query(
        "INSERT INTO notifications(id,user_id,level,type,body) VALUES($1,$2,'Default','Mention',$3) ON CONFLICT(id) DO NOTHING"
      ).bind(&request_id).bind(&member_id).bind(Json(body)).execute(&mut **tx).await.map_err(|e|RuntimeError::database("record mention",e))?;
      if inserted.rows_affected() != 1 {
        return Err(stale());
      }
      let update = reviewed_note::append(
        tx,
        embedding_schema_ready,
        workspace,
        doc,
        actor,
        delta.ok_or_else(unsupported)?,
      )
      .await?;
      Ok(json!({"update":update,"notificationId":request_id}))
    }
    Draft::Comment { thread_id, snapshot } => {
      let mode = review.thread.map_or_else(|| "page".to_owned(), |thread| thread.mode);
      let content = json!({"snapshot":snapshot,"mode":mode});
      let notification = CommentNotification {
        doc_title: title,
        doc_mode: mode,
        mentions: vec![member_id],
      };
      let expected: std::collections::BTreeSet<_> = review
        .others
        .into_iter()
        .chain([review.recipient])
        .map(|value| value.id)
        .collect();
      let value = if thread_id.is_some() {
        replies::insert_reply(
          authorizer,
          tx,
          actor.to_owned(),
          &target.ok_or_else(unsupported)?,
          content,
          notification,
          request_id.clone(),
        )
        .await?
      } else {
        comments::insert_comment(
          authorizer,
          tx,
          actor.to_owned(),
          workspace.to_owned(),
          doc.to_owned(),
          content,
          notification,
          request_id.clone(),
        )
        .await?
      };
      let notifications = value
        .get("notificationIds")
        .and_then(Value::as_array)
        .ok_or_else(unsupported)?;
      // Even if membership or prior replies changed during this transaction,
      // never commit a different set of recipients than the user reviewed.
      let ids: Vec<&str> = notifications.iter().filter_map(Value::as_str).collect();
      let delivered: Vec<String> = sqlx::query_scalar("SELECT user_id FROM notifications WHERE id=ANY($1)")
        .bind(&ids)
        .fetch_all(&mut **tx)
        .await
        .map_err(|e| RuntimeError::database("verify mention recipients", e))?;
      if notifications.len() != expected.len()
        || delivered.into_iter().collect::<std::collections::BTreeSet<_>>() != expected
      {
        return Err(stale());
      }
      Ok(json!({"id":request_id,"threadId":thread_id.as_ref().unwrap_or(&request_id),"notificationIds":notifications}))
    }
  }
}
