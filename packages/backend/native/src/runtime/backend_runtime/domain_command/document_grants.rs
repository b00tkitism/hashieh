//! Grants and their effective permissions. All summaries use the native
//! permission evaluator. Removing an explicit role can *restore* a more
//! powerful member default, so the review binds both before and after.
use affine_core::access_control::{DocRole, DomainCommand, WorkspaceRole};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{Postgres, Transaction};

use super::{
  is_ordinary_workspace_doc, load_command_quota_in, lock_domain_workspace, lock_permission_facts,
  lock_permission_generation,
  reviewed_note::{self, Revision, stale},
  roles,
};
use crate::runtime::{
  RuntimeError, RuntimeResult,
  backend_runtime::permission::{DocumentAccess, PermissionAuthorizer},
};

fn denied() -> RuntimeError {
  RuntimeError::invalid_input("domain_permission_denied")
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Rights {
  role: String,
  allowed: Vec<String>,
}

fn rights(access: &DocumentAccess, member: Option<WorkspaceRole>, direct: Option<DocRole>) -> Rights {
  let decision = access.rights(member, direct);
  Rights {
    role: decision.effective_role.unwrap_or(DocRole::None).as_str().to_owned(),
    allowed: decision
      .decisions
      .into_iter()
      .filter(|d| d.allowed)
      .map(|d| d.action)
      .collect(),
  }
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Person {
  id: String,
  name: String,
  member: bool,
  available: bool,
  direct: Option<String>,
  effective: Rights,
}

#[derive(sqlx::FromRow)]
struct UserRow {
  id: String,
  name: Option<String>,
  available: bool,
  member: Option<String>,
  direct: Option<String>,
}

impl UserRow {
  fn membership(&self) -> RuntimeResult<Option<WorkspaceRole>> {
    self
      .member
      .as_ref()
      .map(|value| WorkspaceRole::parse(value).ok_or_else(denied))
      .transpose()
  }

  fn grant(&self) -> RuntimeResult<Option<DocRole>> {
    self
      .direct
      .as_ref()
      .map(|value| DocRole::parse(value).ok_or_else(denied))
      .transpose()
  }

  fn effective(&self, access: &DocumentAccess, role: Option<DocRole>) -> RuntimeResult<Rights> {
    if !self.available {
      return Ok(Rights {
        role: "none".into(),
        allowed: Vec::new(),
      });
    }
    Ok(rights(access, self.membership()?, role))
  }

  fn person(self, access: &DocumentAccess) -> RuntimeResult<Person> {
    let effective = self.effective(access, self.grant()?)?;
    Ok(Person {
      id: self.id,
      name: self.name.unwrap_or_default(),
      available: self.available,
      member: self.member.is_some(),
      direct: self.direct,
      effective,
    })
  }
}

pub(super) async fn list(
  authorizer: &PermissionAuthorizer,
  tx: &mut Transaction<'_, Postgres>,
  actor: &str,
  workspace: &str,
  doc: &str,
  after: Option<String>,
  limit: u8,
) -> RuntimeResult<Value> {
  if !is_ordinary_workspace_doc(workspace, doc) || !(1..=50).contains(&limit) {
    return Err(denied());
  }
  // The account check, defaults and page of names must describe one state.
  sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
    .execute(&mut **tx)
    .await
    .map_err(|e| RuntimeError::database("start document access read", e))?;
  let access = authorizer.document_access_in(tx, workspace, actor, doc).await?;
  let (workspace_default, doc_default): (String, Option<String>) = sqlx::query_as(
    "SELECT w.member_default_doc_role,d.member_default_role FROM workspace_access_policies w \
     LEFT JOIN doc_access_policies d ON d.workspace_id=w.workspace_id AND d.doc_id=$2 \
     WHERE w.workspace_id=$1 AND (EXISTS (SELECT 1 FROM snapshots WHERE workspace_id=$1 AND guid=$2) OR \
     EXISTS (SELECT 1 FROM updates WHERE workspace_id=$1 AND guid=$2))",
  )
  .bind(workspace)
  .bind(doc)
  .fetch_optional(&mut **tx)
  .await
  .map_err(|e| RuntimeError::database("load document access defaults", e))?
  .ok_or_else(stale)?;
  let inherited = rights(&access, Some(WorkspaceRole::Member), None);
  let admin = rights(&access, Some(WorkspaceRole::Admin), None);
  let public = rights(&access, None, None);
  // Restrict both sides of the union before joining. Include dormant direct
  // grants so a manager can still identify and revoke them.
  let mut rows:Vec<UserRow>=sqlx::query_as(
    r#"WITH candidates AS (
         (SELECT m.user_id AS id FROM workspace_members m JOIN users u ON u.id=m.user_id
          WHERE m.workspace_id=$1 AND m.state='active' AND u.registered AND NOT u.disabled
            AND m.user_id>$3 AND m.role IN ('owner','admin','member')
            AND ($5 OR m.role='owner' OR (m.role='admin' AND $6))
          ORDER BY m.user_id LIMIT $4)
         UNION
         (SELECT principal_id FROM doc_grants WHERE workspace_id=$1 AND doc_id=$2 AND principal_type='user'
           AND principal_id>$3 ORDER BY principal_id LIMIT $4)
       )
       SELECT c.id,u.name,COALESCE(u.registered AND NOT u.disabled,false) AS available,m.role AS member,g.role AS direct
       FROM candidates c
       LEFT JOIN users u ON u.id=c.id
       LEFT JOIN workspace_members m ON m.workspace_id=$1 AND m.user_id=c.id AND m.state='active' AND m.role IN ('member','admin','owner')
       LEFT JOIN doc_grants g ON g.workspace_id=$1 AND g.doc_id=$2 AND g.principal_type='user' AND g.principal_id=c.id
       ORDER BY c.id LIMIT $4"#,
  ).bind(workspace).bind(doc).bind(after.unwrap_or_default()).bind(i64::from(limit)+1)
    .bind(inherited.role!="none").bind(admin.role!="none").fetch_all(&mut **tx).await
    .map_err(|e|RuntimeError::database("list document grants",e))?;
  let more = rows.len() > usize::from(limit);
  rows.truncate(usize::from(limit));
  let items = rows
    .into_iter()
    .map(|row| row.person(&access))
    .collect::<RuntimeResult<Vec<_>>>()?;
  let cursor = if more { items.last().map(|p| &p.id) } else { None };
  Ok(json!({
    "accountId":actor,"workspaceId":workspace,"docId":doc,
    "defaults":{"workspace":workspace_default,"note":doc_default,"member":inherited,"public":public},
    "items":items, "nextAfter":cursor
  }))
}

#[derive(Deserialize, Serialize, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "snake_case")]
pub(in super::super) enum Action {
  Grant,
  Change,
  Revoke,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in super::super) struct Change {
  target_user_id: String,
  action: Action,
  role: Option<String>,
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in super::super) struct Review {
  account_id: String,
  workspace_id: String,
  doc_id: String,
  target: Person,
  action: Action,
  role: Option<String>,
  proposed: Rights,
  if_reactivated: Option<Rights>,
  revision: Revision,
  permission_generation: String,
  #[serde(deserialize_with = "reviewed_note::timestamp")]
  reviewed_at: i64,
}

pub(super) async fn change(
  authorizer: &PermissionAuthorizer,
  tx: &mut Transaction<'_, Postgres>,
  actor: &str,
  workspace: &str,
  doc: &str,
  change: Change,
  expected: Option<Review>,
) -> RuntimeResult<Value> {
  let Change {
    target_user_id,
    action,
    role,
  } = change;
  let next = match (action, role.as_deref()) {
    (Action::Revoke, None) => None,
    (Action::Grant | Action::Change, Some(value)) => Some(
      DocRole::parse(value)
        .filter(|role| {
          matches!(
            role,
            DocRole::Reader | DocRole::Commenter | DocRole::Editor | DocRole::Manager
          )
        })
        .ok_or_else(denied)?,
    ),
    _ => return Err(denied()),
  };
  let shared = reviewed_note::lock(tx, workspace, doc).await?;
  // Read defaults and the actual direct role under the workspace guard.
  // Removing a restrictive override may itself be an expansion, so take
  // the quota lock before the permission row locks even for a revoke.
  lock_domain_workspace(tx, workspace).await?;
  let quota = load_command_quota_in(tx, authorizer.deployment, workspace, true).await?;
  lock_permission_facts(tx, actor, workspace, Some(doc)).await?;
  let previous: Option<String> = sqlx::query_scalar(
    "SELECT role FROM doc_grants WHERE workspace_id=$1 AND doc_id=$2 AND principal_type='user' AND principal_id=$3 FOR UPDATE",
  )
  .bind(workspace)
  .bind(doc)
  .bind(&target_user_id)
  .fetch_optional(&mut **tx)
  .await
  .map_err(|e| RuntimeError::database("locate reviewed grant", e))?;
  let prior = previous
    .as_ref()
    .map(|role| DocRole::parse(role).ok_or_else(denied))
    .transpose()?;
  let command = DomainCommand::TransitionDocRole {
    doc_id: doc.to_owned(),
    current_role: prior,
    new_role: next,
    target_active_member: false,
  };
  authorizer
    .authorize_command_in(
      tx,
      actor,
      workspace,
      Some(doc),
      &command,
      quota.as_ref().map(|q| q.facts()),
    )
    .await?;
  if prior == next || (action == Action::Grant) != prior.is_none() {
    return Err(stale());
  }
  let membership:Option<String>=sqlx::query_scalar(
    "SELECT role FROM workspace_members WHERE workspace_id=$1 AND user_id=$2 AND state='active' AND role IN ('owner','admin','member') FOR SHARE"
  ).bind(workspace).bind(&target_user_id).fetch_optional(&mut **tx).await
    .map_err(|e|RuntimeError::database("check reviewed member",e))?;
  if membership.is_none() && prior.is_none() {
    return Err(denied());
  }
  let user: Option<(String, bool)> =
    sqlx::query_as("SELECT name,registered AND NOT disabled FROM users WHERE id=$1 FOR SHARE")
      .bind(&target_user_id)
      .fetch_optional(&mut **tx)
      .await
      .map_err(|e| RuntimeError::database("check grant recipient", e))?;
  let (name, available) = user.unwrap_or_default();
  if next.is_some() && !available {
    return Err(denied());
  }
  let permission_generation = lock_permission_generation(tx, workspace, None).await?.to_string();
  let access = authorizer.document_access_in(tx, workspace, actor, doc).await?;
  let recipient = UserRow {
    id: target_user_id.clone(),
    name: Some(name),
    member: membership,
    direct: previous,
    available,
  };
  let member = recipient.membership()?;
  let current = rights(&access, member, prior);
  let consequent = rights(&access, member, next);
  let expands = consequent.allowed.iter().any(|key| !current.allowed.contains(key));
  if expands && next.is_none() {
    // The native direct-role transition classifies removal as recovery.
    // Also authorize the rights the recipient would actually gain, including
    // if this same account were reactivated. This is a check, never a write.
    let expansion = DomainCommand::GrantDocRoles {
      doc_id: doc.to_owned(),
      current_roles: vec![None],
      new_role: DocRole::parse(&consequent.role).ok_or_else(denied)?,
    };
    authorizer
      .authorize_command_in(
        tx,
        actor,
        workspace,
        Some(doc),
        &expansion,
        quota.as_ref().map(|q| q.facts()),
      )
      .await?;
  }
  let proposed = recipient.effective(&access, next)?;
  let target = recipient.person(&access)?;
  if next.is_some() && !target.member && proposed.role == "none" {
    return Err(denied());
  }
  let note = reviewed_note::load(tx, workspace, doc, shared, false).await?;
  if (next.is_some() || expands) && note.revision.trashed_at.is_some() {
    return Err(stale());
  }
  let review = Review {
    account_id: actor.to_owned(),
    workspace_id: workspace.to_owned(),
    doc_id: doc.to_owned(),
    target,
    action,
    role,
    proposed,
    if_reactivated: (!available).then_some(consequent),
    revision: note.revision,
    permission_generation,
    reviewed_at: expected.as_ref().map_or(note.clock, |r| r.reviewed_at),
  };
  let Some(expected) = expected else {
    return Ok(json!({"review":review,"sharedTitle":note.shared_title}));
  };
  if expected != review || !matches!(note.clock.checked_sub(review.reviewed_at), Some(0..=120000)) {
    return Err(stale());
  }
  roles::write_doc_role(tx, actor, workspace, doc, &target_user_id, prior, next).await
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::runtime::Deployment;

  #[tokio::test]
  async fn a_revoke_that_would_restore_higher_access_needs_write_authority() {
    let _guard = crate::runtime::migrations::DATABASE_TEST_LOCK.lock().await;
    let Some((pool, workspace, actor)) = super::super::test_support::owner_workspace().await else {
      return;
    };
    let auth = PermissionAuthorizer::new(pool.clone(), Deployment::Cloud);
    let doc = "grant-quota";
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("INSERT INTO storage_reconciliation_checkpoints(kind,scope,status) VALUES('workspace_doc_lifecycle_activation','global','active') ON CONFLICT(kind,scope) DO UPDATE SET status='active'")
      .execute(&mut *tx).await.unwrap();
    sqlx::query("INSERT INTO snapshots(workspace_id,guid,blob,updated_at) VALUES($1,$2,$3,now())")
      .bind(&workspace)
      .bind(doc)
      .bind([0_u8, 0_u8])
      .execute(&mut *tx)
      .await
      .unwrap();
    let mut ids = Vec::new();
    for _ in 0..3 {
      let id = uuid::Uuid::new_v4().simple().to_string();
      sqlx::query(
        "INSERT INTO users(id,name,email,registered,email_verified,disabled) VALUES($1,'Member',$2,true,now(),false)",
      )
      .bind(&id)
      .bind(format!("{id}@example.invalid"))
      .execute(&mut *tx)
      .await
      .unwrap();
      sqlx::query("INSERT INTO workspace_members(workspace_id,user_id,role,state) VALUES($1,$2,'member','active')")
        .bind(&workspace)
        .bind(&id)
        .execute(&mut *tx)
        .await
        .unwrap();
      ids.push(id);
    }
    sqlx::query("INSERT INTO doc_grants(workspace_id,doc_id,principal_type,principal_id,role,granted_by) VALUES($1,$2,'user',$3,'reader',$4)")
      .bind(&workspace).bind(doc).bind(&ids[0]).bind(&actor).execute(&mut *tx).await.unwrap();
    let revoke = || Change {
      target_user_id: ids[0].clone(),
      action: Action::Revoke,
      role: None,
    };
    let result = change(&auth, &mut tx, &actor, &workspace, doc, revoke(), None).await;
    assert!(
      matches!(&result, Err(RuntimeError::InvalidInput(code)) if code=="workspace_readonly"),
      "{result:?}"
    );
    // Real reductions are still possible in a read-only workspace.
    sqlx::query("UPDATE workspace_access_policies SET member_default_doc_role='none' WHERE workspace_id=$1")
      .bind(&workspace)
      .execute(&mut *tx)
      .await
      .unwrap();
    let result = change(&auth, &mut tx, &actor, &workspace, doc, revoke(), None)
      .await
      .unwrap();
    assert_eq!(result["review"]["proposed"]["role"], "none");
    let expected = serde_json::from_value(result["review"].clone()).unwrap();
    change(&auth, &mut tx, &actor, &workspace, doc, revoke(), Some(expected))
      .await
      .unwrap();
    tx.rollback().await.unwrap();
  }
}
