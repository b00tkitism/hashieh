//! One current workspace invitation link, shared by the app and reviewed requests.
//! Reviews identify a revision and expiry. The address itself is only returned
//! for the app's own controls or a freshly authorized clipboard write.
use affine_core::access_control::WorkspaceAction;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{PgPool, Postgres, Transaction};

use super::{lock_permission_facts, lock_permission_generation, lock_workspace, reviewed_note};
use crate::runtime::{
  RuntimeError, RuntimeResult,
  backend_runtime::{permission::PermissionAuthorizer, runtime_state::invite_link::LockedLink},
};

fn stale() -> RuntimeError {
  RuntimeError::invalid_input("invitation_link_changed")
}
fn denied() -> RuntimeError {
  RuntimeError::invalid_input("domain_permission_denied")
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Action {
  // Native UI preserves an unexpired link and can disable the current one.
  Ensure,
  Disable,
  Generate,
  Renew,
  Copy,
  Revoke,
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Review {
  workspace_id: String,
  account_id: String,
  workspace_name: Option<String>,
  action: Action,
  days: Option<u8>,
  #[serde(deserialize_with = "reviewed_note::optional_timestamp")]
  expires_at: Option<i64>,
  permission_generation: String,
  revision: String,
  #[serde(deserialize_with = "reviewed_note::timestamp")]
  reviewed_at: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in super::super) struct Request {
  action: Action,
  days: Option<u8>,
  checked_name: Option<String>,
  expected: Option<Box<Review>>,
}

pub(super) async fn execute(
  authorizer: &PermissionAuthorizer,
  pool: PgPool,
  tx: &mut Transaction<'_, Postgres>,
  actor: &str,
  workspace: &str,
  request: Request,
) -> RuntimeResult<Value> {
  use Action::*;
  let Request {
    action,
    days,
    checked_name,
    expected,
  } = request;
  let ttl = match (action, days) {
    (Generate | Renew | Ensure, Some(n @ (1 | 3 | 7 | 30))) => Some(i64::from(n) * 86_400_000),
    (Copy | Revoke | Disable, None) => None,
    _ => return Err(denied()),
  };
  lock_workspace(tx, workspace).await?;
  lock_permission_facts(tx, actor, workspace, None).await?;
  if !authorizer
    .authorize_workspace_action_in(tx, workspace, Some(actor), WorkspaceAction::UsersManage)
    .await?
    .allowed
  {
    return Err(denied());
  }
  let permission_generation = lock_permission_generation(tx, workspace, None).await?.to_string();
  let mut link = LockedLink::load(pool, tx, workspace).await?;
  let (workspace_name, now): (Option<String>, chrono::DateTime<chrono::Utc>) =
    sqlx::query_as("SELECT name,clock_timestamp() FROM workspaces WHERE id=$1")
      .bind(workspace)
      .fetch_one(&mut **tx)
      .await
      .map_err(|e| RuntimeError::database("read invitation link workspace", e))?;
  // Keep the content policy check at the API boundary, and bind it to the
  // name protected by the row lock. Some new workspaces have no stored name.
  if ttl.is_some() && (checked_name.is_none() || workspace_name.is_some() && checked_name != workspace_name) {
    return Err(stale());
  }
  let now = now.timestamp_millis();
  let expires_at = link.current.as_ref().map(|l| l.expires_at_ms);
  if expires_at.is_some_and(|t| t <= now) {
    return Err(stale());
  }
  let active = expires_at.is_some();
  match action {
    Generate if active => return Err(stale()),
    Renew | Revoke | Copy if !active => return Err(stale()),
    _ => {}
  }
  if !matches!(action, Ensure | Disable) {
    let review = Review {
      workspace_id: workspace.to_owned(),
      account_id: actor.to_owned(),
      workspace_name,
      action,
      days,
      expires_at,
      permission_generation,
      revision: link.revision.clone(),
      reviewed_at: expected.as_ref().map_or(now, |r| r.reviewed_at),
    };
    let Some(expected) = expected else {
      return Ok(json!({"review":review}));
    };
    if *expected != review || !matches!(now.checked_sub(review.reviewed_at), Some(0..=120000)) {
      return Err(stale());
    }
  } else if expected.is_some() {
    return Err(denied());
  }

  let mut changed = false;
  if matches!(action, Renew | Disable | Revoke) {
    changed = link.remove(tx).await?;
  }
  if let Some(ttl) = ttl
    && link.current.is_none()
  {
    link
      .insert(tx, uuid::Uuid::new_v4().simple().to_string(), actor.to_owned(), ttl)
      .await?;
    changed = true;
  }
  let expires_at = link.current.as_ref().map(|r| r.expires_at_ms);
  let mut result =
    json!({"workspaceId":workspace,"accountId":actor,"action":action,"expiresAt":expires_at,"changed":changed});
  if matches!(action, Copy | Ensure) {
    result["inviteId"] = json!(link.current.as_ref().ok_or_else(stale)?.invite_id);
  }
  Ok(result)
}
