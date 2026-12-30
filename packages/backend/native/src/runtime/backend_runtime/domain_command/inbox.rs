//! Workspace inbox. Authorize the stored targets in bounded batches before
//! paging or counting. Never return the raw notification body or a global total.
use std::collections::BTreeSet;

use affine_core::access_control::{DocAction, WorkspaceAction};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{Postgres, Transaction};

use super::{
  catalog::{allowed, denied, require_member, valid},
  is_ordinary_workspace_doc, lock_permission_facts,
};
use crate::runtime::{RuntimeError, RuntimeResult, backend_runtime::permission::PermissionAuthorizer};

const BATCH: i64 = 128;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(in super::super) struct Cursor {
  id: String,
  #[serde(deserialize_with = "super::reviewed_note::timestamp")]
  created_at: i64,
}

#[derive(Deserialize)]
#[serde(
  tag = "action",
  rename_all = "camelCase",
  rename_all_fields = "camelCase",
  deny_unknown_fields
)]
pub(in super::super) enum Operation {
  Page {
    after: Option<Cursor>,
    unread_only: bool,
    limit: u8,
  },
  Unread,
  Get {
    id: String,
  },
  MarkRead {
    id: String,
  },
}

#[derive(sqlx::FromRow)]
struct Item {
  id: String,
  created_at: DateTime<Utc>,
  read: bool,
  kind: String,
  sender: String,
  doc_id: Option<String>,
  title: Option<String>,
  mode: Option<String>,
  block_id: Option<String>,
  element_id: Option<String>,
  thread_id: Option<String>,
  reply_id: Option<String>,
}

impl Item {
  fn project(&self, workspace: &str, manage: bool) -> Option<Value> {
    if !valid(&self.id) || !valid(&self.sender) || self.created_at.timestamp_millis() <= 0 {
      return None;
    }
    let kind = match self.kind.as_str() {
      "Mention" => "mention",
      "Comment" => "comment",
      "CommentMention" => "comment-mention",
      "Invitation" => "invitation",
      "InvitationAccepted" if manage => "invitation-accepted",
      "InvitationBlocked" if manage => "invitation-blocked",
      "InvitationRejected" if manage => "invitation-rejected",
      "InvitationReviewRequest" if manage => "invitation-review-request",
      "InvitationReviewApproved" => "invitation-review-approved",
      "InvitationReviewDeclined" => "invitation-review-declined",
      _ => return None,
    };
    let mut entry = json!({
      "id":self.id,"createdAt":self.created_at.timestamp_millis(),
      "read":self.read,"kind":kind,"senderId":self.sender,
    });
    if kind.starts_with("invitation") {
      return Some(entry);
    }
    let doc = self.doc_id.as_deref()?;
    if !valid(doc) || !is_ordinary_workspace_doc(workspace, doc) {
      return None;
    }
    let mode = self.mode.as_deref()?;
    if !matches!(mode, "page" | "edgeless") {
      return None;
    }
    entry["docId"] = json!(doc);
    entry["title"] = json!(self.title.as_deref().unwrap_or_default());
    entry["mode"] = json!(mode);
    if kind == "mention" {
      for (key, value) in [("blockId", &self.block_id), ("elementId", &self.element_id)] {
        if let Some(id) = value.as_deref().filter(|id| valid(id)) {
          entry[key] = json!(id);
        }
      }
    } else {
      entry["threadId"] = json!(self.thread_id.as_deref().filter(|id| valid(id))?);
      if let Some(id) = &self.reply_id {
        if !valid(id) {
          return None;
        }
        entry["replyId"] = json!(id);
      }
    }
    Some(entry)
  }
}

async fn batch(
  tx: &mut Transaction<'_, Postgres>,
  actor: &str,
  workspace: &str,
  id: Option<&str>,
  after: Option<(DateTime<Utc>, String)>,
  unread_only: bool,
) -> RuntimeResult<Vec<Item>> {
  let (date, cursor) = after.unzip();
  sqlx::query_as(
    r#"SELECT n.id, n.created_at, n.read, n.type::text AS kind, n.body->>'createdByUserId' AS sender,
         n.body#>>'{doc,id}' AS doc_id, left(n.body#>>'{doc,title}',255) AS title,
         CASE WHEN n.type IN ('Comment','CommentMention') THEN
           CASE WHEN c.content->>'mode'='edgeless' THEN 'edgeless' ELSE 'page' END
           ELSE n.body#>>'{doc,mode}' END AS mode, n.body#>>'{doc,blockId}' AS block_id, n.body#>>'{doc,elementId}' AS element_id,
         n.body->>'commentId' AS thread_id, n.body->>'replyId' AS reply_id
       FROM notifications n
       LEFT JOIN comments c ON n.type IN ('Comment','CommentMention') AND c.id=n.body->>'commentId'
         AND c.workspace_id=$2 AND c.doc_id=n.body#>>'{doc,id}' AND c.deleted_at IS NULL
       WHERE n.user_id=$1 AND n.body->>'workspaceId'=$2 AND n.body->>'createdByUserId' IS NOT NULL
         AND ($3::text IS NULL OR n.id=$3)
         AND ($4::timestamptz IS NULL OR (n.created_at,n.id COLLATE "C")<($4,$5))
         AND (NOT $6 OR NOT n.read)
         AND (n.type NOT IN ('Mention','Comment','CommentMention') OR (
           NOT EXISTS (SELECT 1 FROM workspace_pages p WHERE p.workspace_id=$2 AND p.page_id=n.body#>>'{doc,id}'
             AND (p.lifecycle_state IS NOT NULL OR p.blocked))
           AND (EXISTS (SELECT 1 FROM snapshots s WHERE s.workspace_id=$2 AND s.guid=n.body#>>'{doc,id}')
             OR EXISTS (SELECT 1 FROM updates u WHERE u.workspace_id=$2 AND u.guid=n.body#>>'{doc,id}'))
           AND (n.type='Mention' OR (c.id IS NOT NULL
               AND (n.body->>'replyId' IS NULL OR EXISTS (
                 SELECT 1 FROM replies r WHERE r.id=n.body->>'replyId' AND r.comment_id=c.id AND r.workspace_id=$2
                   AND r.doc_id=c.doc_id AND r.deleted_at IS NULL
               ))
           ))
         ))
       ORDER BY n.created_at DESC, n.id COLLATE "C" DESC LIMIT $7"#,
  )
  .bind(actor)
  .bind(workspace)
  .bind(id)
  .bind(date)
  .bind(cursor)
  .bind(unread_only)
  .bind(BATCH)
  .fetch_all(&mut **tx)
  .await
  .map_err(|e| RuntimeError::database("read workspace inbox", e))
}

pub(super) async fn execute(
  authorizer: &PermissionAuthorizer,
  tx: &mut Transaction<'_, Postgres>,
  actor: &str,
  workspace: &str,
  op: Operation,
) -> RuntimeResult<Value> {
  let marking = matches!(op, Operation::MarkRead { .. });
  let counting = matches!(op, Operation::Unread);
  let (id, mut cursor, unread_only, limit) = match op {
    Operation::Page {
      after,
      unread_only,
      limit,
    } => {
      if !(1..=50).contains(&limit) {
        return Err(denied());
      }
      let cursor = match after {
        Some(after) => Some((
          DateTime::from_timestamp_millis(after.created_at).ok_or_else(denied)?,
          after.id,
        )),
        None => None,
      };
      (None, cursor, unread_only, limit as usize)
    }
    Operation::Get { id } | Operation::MarkRead { id } => (Some(id), None, false, 1),
    Operation::Unread => (None, None, true, 0),
  };
  if marking {
    // Look up only the caller's own target. Hold the same permission locks
    // as grants and membership commands while checking and updating it.
    let doc: Option<String> = sqlx::query_scalar(
      "SELECT body#>>'{doc,id}' FROM notifications WHERE user_id=$1 AND body->>'workspaceId'=$2 AND id=$3",
    )
    .bind(actor)
    .bind(workspace)
    .bind(id.as_deref())
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| RuntimeError::database("resolve notification", e))?
    .flatten();
    if let Some(doc) = doc.as_deref().filter(|id| is_ordinary_workspace_doc(workspace, id)) {
      super::reviewed_note::lock(tx, workspace, doc).await?;
    }
    lock_permission_facts(tx, actor, workspace, doc.as_deref()).await?;
  } else {
    // All batches, comment checks and permission decisions see one snapshot.
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
      .execute(&mut **tx)
      .await
      .map_err(|e| RuntimeError::database("begin inbox read", e))?;
  }
  require_member(tx, authorizer, workspace, actor).await?;
  let manage = authorizer
    .authorize_workspace_action_in(tx, workspace, Some(actor), WorkspaceAction::UsersManage)
    .await?
    .allowed;
  let shared = !crate::runtime::workspace_lifecycle_active_in(tx).await?;
  let mut index = None;
  let mut items = Vec::new();
  let mut count = 0u64;
  loop {
    let rows = batch(tx, actor, workspace, id.as_deref(), cursor, unread_only).await?;
    let full = rows.len() == BATCH as usize;
    cursor = rows.last().map(|row| (row.created_at, row.id.clone()));
    let candidates: Vec<Value> = rows.iter().filter_map(|row| row.project(workspace, manage)).collect();
    let mut docs: BTreeSet<String> = candidates
      .iter()
      .filter_map(|row| row["docId"].as_str().map(String::from))
      .collect();
    if shared && !docs.is_empty() {
      if index.is_none() {
        index = Some(super::reviewed_note::shared_active_ids(tx, workspace).await?);
      }
      if let Some(active) = &index {
        docs.retain(|doc| active.contains(doc));
      }
    }
    let readable = allowed(tx, authorizer, workspace, actor, docs, DocAction::Read).await?;
    let discussions = candidates
      .iter()
      .filter(|row| row["threadId"].is_string())
      .filter_map(|row| {
        row["docId"]
          .as_str()
          .filter(|id| readable.contains(*id))
          .map(String::from)
      })
      .collect();
    let comments = allowed(tx, authorizer, workspace, actor, discussions, DocAction::CommentsRead).await?;
    for entry in candidates {
      if let Some(doc) = entry["docId"].as_str()
        && (!readable.contains(doc) || (entry["threadId"].is_string() && !comments.contains(doc)))
      {
        continue;
      }
      if counting {
        count += 1;
        continue;
      }
      if let Some(id) = &id {
        if !marking {
          return Ok(json!({"item":entry}));
        }
        let updated = sqlx::query(
          "UPDATE notifications SET read=true,updated_at=clock_timestamp()
          WHERE id=$1 AND user_id=$2 AND body->>'workspaceId'=$3 AND NOT read",
        )
        .bind(id)
        .bind(actor)
        .bind(workspace)
        .execute(&mut **tx)
        .await
        .map_err(|e| RuntimeError::database("mark notification read", e))?
        .rows_affected();
        return Ok(json!({"changed":updated == 1}));
      }
      if items.len() == limit {
        return Ok(json!({"items":items,"hasMore":true}));
      }
      items.push(entry);
    }
    if !full {
      break;
    }
  }
  if id.is_some() {
    return Ok(json!({"missing":true}));
  }
  if counting {
    return Ok(json!({"count":count}));
  }
  Ok(json!({"items":items,"hasMore":false}))
}
