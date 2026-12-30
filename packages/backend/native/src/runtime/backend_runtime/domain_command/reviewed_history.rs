//! Page history has no client-supplied content. Resolve and lock the selected
//! row, derive the Yjs delta from the two stored versions, and archive and
//! write together. The same guard protects previews from stale permissions.
use affine_core::access_control::{DocAction, DomainCommand, WorkspaceAction};
use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{Postgres, Row, Transaction, postgres::PgRow};

use super::{
  history, load_command_quota_in, lock_doc_permission_facts, lock_domain_workspace, lock_permission_facts,
  lock_permission_generation,
  reviewed_note::{self, MAX_BYTES, Revision, append, current, stale},
};
use crate::runtime::{RuntimeError, RuntimeResult, backend_runtime::permission::PermissionAuthorizer};

fn denied() -> RuntimeError {
  RuntimeError::invalid_input("domain_permission_denied")
}
fn unsupported() -> RuntimeError {
  RuntimeError::invalid_input("history_revision_unavailable")
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Author {
  id: String,
  name: String,
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Entry {
  #[serde(deserialize_with = "reviewed_note::timestamp")]
  timestamp: i64,
  #[serde(deserialize_with = "reviewed_note::timestamp")]
  expires_at: i64,
  author: Option<Author>,
  version: String,
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in super::super) struct Review {
  workspace_id: String,
  account_id: String,
  doc_id: String,
  revision: Revision,
  permission_generation: String,
  selected: Entry,
  title: String,
  published: bool,
  #[serde(deserialize_with = "reviewed_note::timestamp")]
  reviewed_at: i64,
}

#[derive(Deserialize)]
#[serde(
  tag = "action",
  rename_all = "snake_case",
  rename_all_fields = "camelCase",
  deny_unknown_fields
)]
pub(in super::super) enum Operation {
  List {
    #[serde(default, deserialize_with = "reviewed_note::optional_timestamp")]
    before: Option<i64>,
    limit: u8,
  },
  Inspect {
    #[serde(deserialize_with = "reviewed_note::timestamp")]
    timestamp: i64,
    mode: Mode,
  },
  Restore {
    #[serde(deserialize_with = "reviewed_note::timestamp")]
    timestamp: i64,
    expected: Option<Box<Review>>,
  },
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub(in super::super) enum Mode {
  Preview,
  Compare,
  Check,
}

fn entry(row: &PgRow) -> Entry {
  let author: Option<String> = row.get("author");
  Entry {
    timestamp: row.get::<DateTime<Utc>, _>("timestamp").timestamp_millis(),
    expires_at: row.get::<DateTime<Utc>, _>("expired_at").timestamp_millis(),
    author: author.map(|id| Author {
      id,
      name: row.get("name"),
    }),
    version: row.get("version"),
  }
}

async fn list(
  tx: &mut Transaction<'_, Postgres>,
  actor: &str,
  workspace: &str,
  doc: &str,
  before: Option<i64>,
  limit: u8,
) -> RuntimeResult<Value> {
  if !(1..=50).contains(&limit) {
    return Err(denied());
  }
  // Do not fetch any blobs here or return names of departed users.
  let rows = sqlx::query(
    "SELECT h.timestamp,h.expired_at,h.xmin::text AS version,u.id AS author,u.name
     FROM snapshot_histories h
     LEFT JOIN workspace_members m ON m.workspace_id=h.workspace_id AND m.user_id=h.created_by AND m.state='active'
     LEFT JOIN users u ON u.id=m.user_id AND u.registered AND NOT u.disabled
     WHERE h.workspace_id=$1 AND h.guid=$2 AND h.expired_at>statement_timestamp()
     AND ($3::timestamptz IS NULL OR h.timestamp<$3) ORDER BY h.timestamp DESC LIMIT $4",
  )
  .bind(workspace)
  .bind(doc)
  .bind(before.and_then(DateTime::<Utc>::from_timestamp_millis))
  .bind(i64::from(limit) + 1)
  .fetch_all(&mut **tx)
  .await
  .map_err(|e| RuntimeError::database("list page history", e))?;
  let items = rows.iter().take(usize::from(limit)).map(entry).collect::<Vec<_>>();
  Ok(json!({"workspaceId":workspace,"docId":doc,"accountId":actor,"items":items,"more":rows.len()>usize::from(limit)}))
}

async fn selected(
  tx: &mut Transaction<'_, Postgres>,
  workspace: &str,
  doc: &str,
  timestamp: i64,
  with_data: bool,
) -> RuntimeResult<(Entry, Vec<u8>)> {
  let row = sqlx::query(
    "SELECT h.timestamp,h.expired_at,h.xmin::text AS version,u.id AS author,u.name,
     CASE WHEN $4 AND octet_length(h.blob)<=$5 THEN h.blob END AS blob
     FROM snapshot_histories h
     LEFT JOIN workspace_members m ON m.workspace_id=h.workspace_id AND m.user_id=h.created_by AND m.state='active'
     LEFT JOIN users u ON u.id=m.user_id AND u.registered AND NOT u.disabled
     WHERE h.workspace_id=$1 AND h.guid=$2 AND h.timestamp=$3 AND h.expired_at>clock_timestamp() FOR UPDATE OF h",
  )
  .bind(workspace)
  .bind(doc)
  .bind(DateTime::<Utc>::from_timestamp_millis(timestamp).ok_or_else(stale)?)
  .bind(with_data)
  .bind(MAX_BYTES)
  .fetch_optional(&mut **tx)
  .await
  .map_err(|e| RuntimeError::database("read page revision", e))?
  .ok_or_else(|| RuntimeError::invalid_input("doc_history_not_found"))?;
  let bytes: Option<Vec<u8>> = row.get("blob");
  if with_data && bytes.is_none() {
    return Err(RuntimeError::CurrentDocLimit);
  }
  Ok((entry(&row), bytes.unwrap_or_default()))
}

// Reading a revision and appending its compensation must fit the same
// bounded read path. Include all pending updates, even after compaction.
async fn prepare(bytes: Vec<u8>, source: Option<Vec<u8>>) -> RuntimeResult<(String, Option<Vec<u8>>)> {
  // Parsing, validating ancestry and generating the update share the native
  // document validation budget. A timeout cannot leave a partial restore.
  let permit = crate::doc::try_validation_slot().map_err(|_| unsupported())?;
  tokio::time::timeout(
    std::time::Duration::from_secs(3),
    crate::blocking::spawn(permit, move || {
      let snapshot = y_octo::Doc::try_from_binary_v1_with_limits(&bytes, &y_octo::ReadLimits::default())
        .map_err(|_| unsupported())?;
      if snapshot.has_pending_updates() {
        return Err(unsupported());
      }
      let title = affine_doc_loader::parse_page_doc(bytes.clone(), Some(0))
        .map_err(|_| unsupported())?
        .ok_or_else(unsupported)?
        .title;
      if title.len() > 65536 {
        return Err(unsupported());
      }
      let update = source
        .map(|current| y_octo::revert_update_v1(&current, &bytes).map_err(|_| unsupported()))
        .transpose()?;
      if update.as_ref().is_some_and(|u| u.len() > MAX_BYTES as usize) {
        return Err(RuntimeError::CurrentDocLimit);
      }
      Ok((title, update))
    }),
  )
  .await
  .map_err(|_| unsupported())?
  .map_err(|_| unsupported())?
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
  let shared = reviewed_note::lock(tx, workspace, doc).await?;
  lock_domain_workspace(tx, workspace).await?;
  // A plan may have changed since the selected version was archived.
  // Never derive retention from the age of a previous backup.
  let restoring = matches!(operation, Operation::Restore { .. });
  let quota = if restoring {
    load_command_quota_in(tx, authorizer.deployment, workspace, true).await?
  } else {
    None
  };
  lock_permission_facts(tx, actor, workspace, Some(doc)).await?;
  let retention = if restoring {
    let facts = quota.as_ref().ok_or_else(denied)?.facts();
    let seconds = facts.grant.limits.history_period;
    if seconds <= 0 {
      return Err(unsupported());
    }
    authorizer
      .authorize_commands_in(
        tx,
        actor,
        workspace,
        Some(doc),
        &[
          DomainCommand::RecoverDoc { doc_id: doc.into() },
          DomainCommand::UpdateDoc { doc_id: doc.into() },
        ],
        Some(facts),
      )
      .await?;
    seconds
  } else {
    0
  };
  for action in [WorkspaceAction::Sync, WorkspaceAction::UsersRead] {
    if !authorizer
      .authorize_workspace_action_in(tx, workspace, Some(actor), action)
      .await?
      .allowed
    {
      return Err(denied());
    }
  }
  for action in [DocAction::Read, DocAction::HistoryRead] {
    if !authorizer
      .authorize_doc_action_in(tx, workspace, Some(actor), doc, action)
      .await?
      .allowed
    {
      return Err(denied());
    }
  }
  let permission_generation = lock_permission_generation(tx, workspace, None).await?.to_string();
  let note = reviewed_note::load(tx, workspace, doc, shared, false).await?;
  if note.revision.trashed_at.is_some() {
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
  .map_err(|e| RuntimeError::database("read history sharing state", e))?;
  if blocked {
    return Err(denied());
  }
  let (timestamp, expected) = match operation {
    Operation::List { before, limit } => return list(tx, actor, workspace, doc, before, limit).await,
    Operation::Inspect { timestamp, mode } => {
      let (item, blob) = selected(tx, workspace, doc, timestamp, mode != Mode::Check).await?;
      let current = if mode == Mode::Compare {
        Some(BASE64.encode(current(tx, workspace, doc).await?.current.blob))
      } else {
        None
      };
      let title = if mode == Mode::Check {
        None
      } else {
        Some(prepare(blob.clone(), None).await?.0)
      };
      return Ok(json!({
        "workspaceId":workspace,"accountId":actor,"docId":doc,"selected":item,"title":title,
        "snapshot":(mode!=Mode::Check).then(||BASE64.encode(blob)),"current":current,
        "updatedAt":note.revision.updated_at,"permissionGeneration":permission_generation,
      }));
    }
    Operation::Restore { timestamp, expected } => (timestamp, expected),
  };
  let (item, blob) = selected(tx, workspace, doc, timestamp, true).await?;
  let before = current(tx, workspace, doc).await?;
  if before.current.updated_at.timestamp_millis() != note.revision.updated_at {
    return Err(stale());
  }
  let (title, update) = prepare(blob, Some(before.current.blob.clone())).await?;
  let update = update.ok_or_else(unsupported)?;
  before.check_append(&update)?;
  let before = before.current;
  let root = if shared && note.shared_title.as_ref() != Some(&title) {
    lock_doc_permission_facts(tx, actor, workspace, workspace).await?;
    authorizer
      .authorize_command_in(
        tx,
        actor,
        workspace,
        Some(workspace),
        &DomainCommand::AppendRootUpdate {
          doc_id: workspace.into(),
        },
        quota.as_ref().map(|q| q.facts()),
      )
      .await?;
    let root = current(tx, workspace, workspace).await?;
    let update = affine_doc_loader::update_existing_root_doc_meta_title(&root.current.blob, doc, &title)
      .map_err(|_| unsupported())?
      .ok_or_else(unsupported)?;
    root.check_append(&update)?;
    Some(update)
  } else {
    None
  };
  let now: DateTime<Utc> = sqlx::query_scalar("SELECT clock_timestamp()")
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| RuntimeError::database("check page restore time", e))?;
  let now = now.timestamp_millis();
  if item.expires_at <= now {
    return Err(stale());
  }
  let review = Review {
    workspace_id: workspace.into(),
    account_id: actor.into(),
    doc_id: doc.into(),
    permission_generation,
    revision: note.revision,
    selected: item,
    title,
    published,
    reviewed_at: expected.as_ref().map_or(now, |r| r.reviewed_at),
  };
  let Some(expected) = expected else {
    return Ok(json!({"review":review,"sharedTitle":note.shared_title}));
  };
  if *expected != review || !matches!(now.checked_sub(review.reviewed_at), Some(0..=120000)) {
    return Err(stale());
  }
  let author = before.updated_by.clone();
  let archived = history::archive(tx, workspace, doc, before, retention, author.as_deref()).await?;
  let result = append(tx, embedding_schema_ready, workspace, doc, actor, update).await?;
  let root = if let Some(update) = root {
    Some(append(tx, embedding_schema_ready, workspace, workspace, actor, update).await?)
  } else {
    None
  };
  Ok(json!({"update":result,"root":root,"archivedAt":archived.timestamp_millis()}))
}
