//! List the actor's current notes without fetching note bodies or exposing
//! the number of skipped records. Recheck permissions on every page.
use std::collections::BTreeSet;

use affine_core::access_control::{DocAction, WorkspaceAction};
use serde_json::{Value, json};
use sqlx::{Postgres, Transaction};

use super::is_ordinary_workspace_doc;
use crate::runtime::{RuntimeError, RuntimeResult, backend_runtime::permission::PermissionAuthorizer};

const BATCH: i64 = 128;

pub(super) fn denied() -> RuntimeError {
  RuntimeError::invalid_input("domain_permission_denied")
}

pub(super) fn valid(value: &str) -> bool {
  (1..=512).contains(&value.len())
    && value != "."
    && value != ".."
    && value.bytes().all(|c| c.is_ascii_alphanumeric() || b"-_.~".contains(&c))
}

pub(super) async fn require_member(
  tx: &mut Transaction<'_, Postgres>,
  authorizer: &PermissionAuthorizer,
  workspace: &str,
  actor: &str,
) -> RuntimeResult<()> {
  let active: bool = sqlx::query_scalar(
    "SELECT EXISTS(SELECT 1 FROM workspace_members m JOIN users u ON u.id=m.user_id
      WHERE m.workspace_id=$1 AND m.user_id=$2 AND m.state='active' AND m.role IN ('owner','admin','member')
      AND u.registered AND NOT u.disabled)",
  )
  .bind(workspace)
  .bind(actor)
  .fetch_one(&mut **tx)
  .await
  .map_err(|e| RuntimeError::database("check active membership", e))?;
  if !active
    || !authorizer
      .authorize_workspace_action_in(tx, workspace, Some(actor), WorkspaceAction::Sync)
      .await?
      .allowed
  {
    return Err(denied());
  }
  Ok(())
}

pub(super) async fn allowed(
  tx: &mut Transaction<'_, Postgres>,
  authorizer: &PermissionAuthorizer,
  workspace: &str,
  actor: &str,
  ids: BTreeSet<String>,
  action: DocAction,
) -> RuntimeResult<BTreeSet<String>> {
  if ids.is_empty() {
    return Ok(ids);
  }
  let docs: Vec<String> = ids.into_iter().collect();
  let decisions = authorizer
    .authorize_doc_action_batch_in(tx, workspace, Some(actor), &docs, action)
    .await?;
  Ok(
    decisions
      .into_iter()
      .filter_map(|(id, decision)| decision.allowed.then_some(id))
      .collect(),
  )
}

pub(super) async fn execute(
  authorizer: &PermissionAuthorizer,
  tx: &mut Transaction<'_, Postgres>,
  actor: &str,
  workspace: &str,
  after: Option<String>,
  only: Option<Vec<String>>,
  limit: u8,
) -> RuntimeResult<Value> {
  if !(1..=100).contains(&limit)
    || after.as_deref().is_some_and(|id| !valid(id))
    || only.as_ref().is_some_and(|ids| {
      !(1..=100).contains(&ids.len())
        || ids.iter().any(|id| !valid(id))
        || ids.iter().collect::<BTreeSet<_>>().len() != ids.len()
    })
  {
    return Err(denied());
  }
  sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
    .execute(&mut **tx)
    .await
    .map_err(|e| RuntimeError::database("begin note catalog", e))?;
  require_member(tx, authorizer, workspace, actor).await?;
  let shared = if crate::runtime::workspace_lifecycle_active_in(tx).await? {
    None
  } else {
    Some(super::reviewed_note::shared_active_ids(tx, workspace).await?)
  };
  let limit = usize::from(limit);
  let mut cursor = after.unwrap_or_default();
  let mut ids = Vec::new();
  loop {
    // One result per logical note, even while edits are awaiting compaction.
    // The byte order must agree with the local cursor on every server locale.
    let rows: Vec<String> = sqlx::query_scalar(
      r#"SELECT source.id FROM (
          SELECT guid COLLATE "C" AS id FROM snapshots WHERE workspace_id=$1 AND guid COLLATE "C">$2
            AND ($4::text[] IS NULL OR guid=ANY($4))
          UNION SELECT guid COLLATE "C" FROM updates WHERE workspace_id=$1 AND guid COLLATE "C">$2
            AND ($4::text[] IS NULL OR guid=ANY($4))
        ) source WHERE NOT EXISTS (
          SELECT 1 FROM workspace_pages p WHERE p.workspace_id=$1 AND p.page_id=source.id
          AND (p.lifecycle_state IS NOT NULL OR p.blocked)
        ) ORDER BY source.id LIMIT $3"#,
    )
    .bind(workspace)
    .bind(&cursor)
    .bind(BATCH)
    .bind(only.as_deref())
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| RuntimeError::database("list note ids", e))?;
    let Some(last) = rows.last() else {
      break;
    };
    let full = rows.len() == BATCH as usize;
    cursor = last.clone();
    let candidates = rows
      .into_iter()
      .filter(|id| {
        valid(id)
          && is_ordinary_workspace_doc(workspace, id)
          && shared.as_ref().is_none_or(|active| active.contains(id))
      })
      .collect();
    let readable = allowed(tx, authorizer, workspace, actor, candidates, DocAction::Read).await?;
    ids.extend(readable);
    if ids.len() > limit || !full {
      break;
    }
  }
  let has_more = ids.len() > limit;
  ids.truncate(limit);
  Ok(json!({"ids":ids,"hasMore":has_more}))
}
