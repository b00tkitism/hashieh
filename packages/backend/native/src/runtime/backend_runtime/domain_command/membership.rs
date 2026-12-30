//! Workspace administration shares the normal permission and seat commands.
//! A review never contains an invitation id (an addressable email token).
use affine_core::access_control::{DomainCommand, WorkspaceAction, WorkspaceRole};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{Postgres, Row, Transaction};

use super::{
  authorize_domain, lock_permission_facts, lock_permission_generation, lock_workspace, members, reviewed_note, roles,
};
use crate::runtime::{RuntimeError, RuntimeResult, backend_runtime::permission::PermissionAuthorizer};

fn stale() -> RuntimeError {
  RuntimeError::invalid_input("workspace_membership_changed")
}

fn denied() -> RuntimeError {
  RuntimeError::invalid_input("domain_permission_denied")
}

#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(
  tag = "action",
  rename_all = "snake_case",
  rename_all_fields = "camelCase",
  deny_unknown_fields
)]
pub(in super::super) enum Change {
  Invite { email: String },
  Approve { user_id: String },
  Remove { user_id: String, pending: bool },
  Role { user_id: String, role: String },
}

#[derive(PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Target {
  user_id: String,
  name: String,
  // Only for the host to identify an unregistered email invitation.
  email: Option<String>,
  state: String,
  role: String,
  source: Option<String>,
  revision: String,
}

#[derive(PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in super::super) struct Review {
  workspace_id: String,
  account_id: String,
  workspace_name: Option<String>,
  change: Change,
  target: Option<Target>,
  permission_generation: String,
  invitation_generation: Option<String>,
  #[serde(deserialize_with = "reviewed_note::timestamp")]
  reviewed_at: i64,
}

async fn require_manager(
  authorizer: &PermissionAuthorizer,
  tx: &mut Transaction<'_, Postgres>,
  actor: &str,
  workspace: &str,
) -> RuntimeResult<()> {
  lock_permission_facts(tx, actor, workspace, None).await?;
  if !authorizer
    .authorize_workspace_action_in(tx, workspace, Some(actor), WorkspaceAction::UsersManage)
    .await?
    .allowed
  {
    return Err(denied());
  }
  Ok(())
}

pub(super) async fn list(
  authorizer: &PermissionAuthorizer,
  tx: &mut Transaction<'_, Postgres>,
  actor: &str,
  workspace: &str,
  after: Option<String>,
  limit: u8,
) -> RuntimeResult<Value> {
  if !(1..=50).contains(&limit) {
    return Err(denied());
  }
  require_manager(authorizer, tx, actor, workspace).await?;
  // Placeholder accounts get the email's local part as a name. Keep that
  // private. The host can still identify a recipient when cancelling.
  let rows = sqlx::query(
    r#"SELECT u.id, CASE WHEN u.registered THEN u.name ELSE '' END AS name,
      i.status,i.kind,i.requested_role,i.created_at
      FROM workspace_invitations i JOIN users u ON u.id=i.invitee_user_id
      WHERE i.workspace_id=$1 AND ($2::text IS NULL OR i.invitee_user_id>$2)
        AND i.status IN ('pending','waiting_review','waiting_seat')
        AND (i.expires_at IS NULL OR i.expires_at>statement_timestamp())
        AND NOT EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id=$1
          AND m.user_id=i.invitee_user_id AND m.state='active')
      ORDER BY i.invitee_user_id LIMIT $3"#,
  )
  .bind(workspace)
  .bind(after)
  .bind(i64::from(limit) + 1)
  .fetch_all(&mut **tx)
  .await
  .map_err(|e| RuntimeError::database("list pending workspace invitations", e))?;
  let items = rows
    .iter()
    .take(usize::from(limit))
    .map(|row| {
      json!({
        "userId": row.get::<String,_>("id"),
        "name": row.get::<String,_>("name"),
        "state": row.get::<String,_>("status"),
        "source": row.get::<String,_>("kind"),
        "role": row.get::<String,_>("requested_role"),
        "createdAt": row.get::<chrono::DateTime<chrono::Utc>,_>("created_at").timestamp_millis(),
      })
    })
    .collect::<Vec<_>>();
  Ok(json!({
    "workspaceId": workspace, "accountId": actor, "items": items, "more": rows.len()>usize::from(limit)
  }))
}

async fn target(tx: &mut Transaction<'_, Postgres>, workspace: &str, user: &str) -> RuntimeResult<Target> {
  // Seat changes lock users before workspaces. Do not wait on their locks
  // while holding the workspace. A concurrent rename requires a new review.
  let row =
    sqlx::query(r#"SELECT registered,name,email,xmin::text AS version FROM users WHERE id=$1 FOR SHARE NOWAIT"#)
      .bind(user)
      .fetch_optional(&mut **tx)
      .await
      .map_err(|e| match e.as_database_error().and_then(|db| db.code()).as_deref() {
        Some("55P03") => stale(),
        _ => RuntimeError::database("read membership recipient", e),
      })?
      .ok_or_else(stale)?;
  let registered: bool = row.get("registered");
  let member = sqlx::query(
    "SELECT state,role,NULL::text AS kind,xmin::text AS version FROM workspace_members
     WHERE workspace_id=$1 AND user_id=$2 AND state='active' FOR UPDATE",
  )
  .bind(workspace)
  .bind(user)
  .fetch_optional(&mut **tx)
  .await
  .map_err(|e| RuntimeError::database("read current membership", e))?;
  let record = if let Some(active) = member {
    active
  } else {
    sqlx::query(
      "SELECT status AS state,requested_role AS role,kind,xmin::text AS version FROM workspace_invitations
       WHERE workspace_id=$1 AND invitee_user_id=$2 AND status IN ('pending','waiting_review','waiting_seat')
       AND (expires_at IS NULL OR expires_at>clock_timestamp()) FOR UPDATE",
    )
    .bind(workspace)
    .bind(user)
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| RuntimeError::database("read pending membership", e))?
    .ok_or_else(stale)?
  };
  let source: Option<String> = record.get("kind");
  Ok(Target {
    user_id: user.into(),
    name: if registered { row.get("name") } else { String::new() },
    email: (!registered && source.as_deref() == Some("email")).then(|| row.get("email")),
    state: record.get("state"),
    role: record.get("role"),
    source,
    revision: format!(
      "{}:{}",
      row.get::<String, _>("version"),
      record.get::<String, _>("version")
    ),
  })
}

async fn check(
  authorizer: &PermissionAuthorizer,
  tx: &mut Transaction<'_, Postgres>,
  actor: &str,
  workspace: &str,
  change: &Change,
  expected: Option<&Review>,
) -> RuntimeResult<Review> {
  require_manager(authorizer, tx, actor, workspace).await?;
  let target = match change {
    // Never let an unconfirmed address reveal whether somebody has an
    // account or an outstanding invitation. The seat transaction checks
    // for an existing membership or invitation after confirmation.
    Change::Invite { .. } => None,
    Change::Approve { user_id } | Change::Role { user_id, .. } | Change::Remove { user_id, .. } => {
      if actor == user_id {
        return Err(denied());
      }
      let current = target(tx, workspace, user_id).await?;
      let role = WorkspaceRole::parse(&current.role)
        .filter(|r| matches!(r, WorkspaceRole::Admin | WorkspaceRole::Member))
        .ok_or_else(denied)?;
      let command = match change {
        Change::Role { role: next, .. } => {
          let new_role = WorkspaceRole::parse(next)
            .filter(|r| matches!(r, WorkspaceRole::Admin | WorkspaceRole::Member))
            .ok_or_else(denied)?;
          if current.state != "active" || role == new_role {
            return Err(stale());
          }
          Some(DomainCommand::TransitionWorkspaceRole {
            current_role: Some(role),
            new_role,
            target_active_member: true,
          })
        }
        Change::Remove { pending, .. } if *pending == (current.state == "active") => return Err(stale()),
        Change::Remove { .. } => Some(DomainCommand::RevokeWorkspaceMember {
          target_role: role,
          actor_is_target: false,
        }),
        Change::Approve { .. }
          if current.state == "waiting_review"
            && current.source.as_deref() == Some("link")
            && role == WorkspaceRole::Member =>
        {
          None
        }
        _ => return Err(stale()),
      };
      if let Some(command) = command {
        authorize_domain(authorizer, tx, actor, workspace, None, &command).await?;
      }
      Some(current)
    }
  };
  let permission_generation = lock_permission_generation(tx, workspace, None).await?.to_string();
  // The generation row is already locked above. A send/cancel round trip
  // must invalidate a previous preview even when no member row changed.
  let invitation_generation = if matches!(change, Change::Invite { .. }) {
    Some(
      sqlx::query_scalar::<_, i64>(
        "SELECT invitation_generation FROM workspace_sync_permission_generations WHERE workspace_id=$1",
      )
      .bind(workspace)
      .fetch_one(&mut **tx)
      .await
      .map_err(|e| RuntimeError::database("read invitation generation", e))?
      .to_string(),
    )
  } else {
    None
  };
  let (workspace_name, now): (Option<String>, chrono::DateTime<chrono::Utc>) =
    sqlx::query_as("SELECT name,clock_timestamp() FROM workspaces WHERE id=$1")
      .bind(workspace)
      .fetch_one(&mut **tx)
      .await
      .map_err(|e| RuntimeError::database("read membership workspace", e))?;
  let now = now.timestamp_millis();
  let current = Review {
    workspace_id: workspace.into(),
    account_id: actor.into(),
    change: change.clone(),
    target,
    permission_generation,
    invitation_generation,
    workspace_name,
    reviewed_at: expected.map_or(now, |r| r.reviewed_at),
  };
  if expected.is_some_and(|r| r != &current) || !matches!(now.checked_sub(current.reviewed_at), Some(0..=120000)) {
    return Err(stale());
  }
  Ok(current)
}

pub(super) async fn execute(
  authorizer: &PermissionAuthorizer,
  tx: &mut Transaction<'_, Postgres>,
  actor: String,
  workspace: String,
  change: Change,
  expected: Option<Box<Review>>,
) -> RuntimeResult<Value> {
  lock_workspace(tx, &workspace).await?;
  let review = check(authorizer, tx, &actor, &workspace, &change, expected.as_deref()).await?;
  if expected.is_none() {
    return Ok(json!({"review":review}));
  }
  match change {
    Change::Remove { user_id, .. } => members::revoke_workspace_member(authorizer, tx, actor, workspace, user_id).await,
    Change::Role { user_id, role } => Ok(
      roles::transition_workspace(authorizer, tx, actor, workspace, user_id, role)
        .await?
        .value,
    ),
    // Only the seat paths below can send invitations or admit users.
    _ => Err(denied()),
  }
}

// Called with the workspace, owner and recipient already locked by the seat
// transaction. Reviewed operations can only use seats already available.
pub(in super::super) async fn check_seat(
  authorizer: &PermissionAuthorizer,
  tx: &mut Transaction<'_, Postgres>,
  actor: &str,
  workspace: &str,
  change: Change,
  expected: &Value,
) -> RuntimeResult<()> {
  let expected: Review = serde_json::from_value(expected.clone()).map_err(|_| stale())?;
  check(authorizer, tx, actor, workspace, &change, Some(&expected)).await?;
  Ok(())
}
