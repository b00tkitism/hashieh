//! Public links use the same permission rules and writes as the native
//! publish dialog. A review is an optimistic precondition, never authority.
use affine_core::access_control::{DocAction, DomainCommand, WorkspaceAction};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{Postgres, Transaction};

use super::{
  authorize_domain_after_storage_lock, lock_domain_workspace, lock_permission_facts, lock_permission_generation,
  publish::write_published,
  reviewed_note::{self, Revision, stale},
};
use crate::runtime::{RuntimeError, RuntimeResult, backend_runtime::permission::PermissionAuthorizer};

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(in super::super) enum Action {
  PublishPage,
  PublishEdgeless,
  ChangePage,
  ChangeEdgeless,
  Revoke,
  Copy,
}

impl Action {
  fn next(self, current: Option<i16>) -> RuntimeResult<Option<i16>> {
    match (self, current) {
      (Self::PublishPage, None) | (Self::ChangePage, Some(1)) => Ok(Some(0)),
      (Self::PublishEdgeless, None) | (Self::ChangeEdgeless, Some(0)) => Ok(Some(1)),
      (Self::Revoke, Some(0 | 1)) => Ok(None),
      (Self::Copy, Some(0 | 1)) => Ok(current),
      _ => Err(stale()),
    }
  }
}

#[derive(PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in super::super) struct Review {
  account_id: String,
  workspace_id: String,
  doc_id: String,
  action: Action,
  current_mode: Option<i16>,
  revision: Revision,
  permission_generation: String,
  #[serde(deserialize_with = "reviewed_note::timestamp")]
  reviewed_at: i64,
}

pub(super) async fn execute(
  authorizer: &PermissionAuthorizer,
  tx: &mut Transaction<'_, Postgres>,
  actor: &str,
  workspace: &str,
  doc: &str,
  action: Action,
  expected: Option<Review>,
) -> RuntimeResult<Value> {
  let denied = || RuntimeError::invalid_input("domain_permission_denied");
  if action == Action::Copy && expected.is_some() {
    return Err(denied());
  }
  let shared_list = reviewed_note::lock(tx, workspace, doc).await?;
  if action == Action::Copy {
    lock_domain_workspace(tx, workspace).await?;
    lock_permission_facts(tx, actor, workspace, Some(doc)).await?;
  } else {
    let command = if action == Action::Revoke {
      DomainCommand::UnpublishDoc { doc_id: doc.to_owned() }
    } else {
      DomainCommand::PublishDoc { doc_id: doc.to_owned() }
    };
    authorize_domain_after_storage_lock(authorizer, tx, actor, workspace, Some(doc), &command).await?;
  }
  if !authorizer
    .authorize_workspace_action_in(tx, workspace, Some(actor), WorkspaceAction::Sync)
    .await?
    .allowed
    || !authorizer
      .authorize_doc_action_in(tx, workspace, Some(actor), doc, DocAction::Read)
      .await?
      .allowed
  {
    return Err(denied());
  }
  let permission_generation = lock_permission_generation(tx, workspace, None).await?.to_string();
  let target = reviewed_note::load(tx, workspace, doc, shared_list, false).await?;
  let (sharing, blocked, public, published, mode): (Option<bool>, bool, bool, bool, i16) = sqlx::query_as(
    "SELECT (SELECT sharing_enabled FROM workspace_access_policies WHERE workspace_id=$1), \
     COALESCE(page.blocked,false),COALESCE(policy.visibility='public' AND policy.public_role='external' AND \
     policy.published_at IS NOT NULL,false),page.published_at IS NOT NULL,COALESCE(page.mode,0)::smallint \
     FROM (SELECT 1) anchor LEFT JOIN doc_access_policies policy ON policy.workspace_id=$1 AND policy.doc_id=$2 \
     LEFT JOIN workspace_pages page ON page.workspace_id=$1 AND page.page_id=$2",
  )
  .bind(workspace)
  .bind(doc)
  .fetch_one(&mut **tx)
  .await
  .map_err(|error| RuntimeError::database("check reviewed publication", error))?;
  // Revocation must remain possible when new sharing is disabled.
  if action != Action::Revoke {
    if sharing != Some(true) || blocked {
      return Err(denied());
    }
    if target.revision.trashed_at.is_some() {
      return Err(stale());
    }
  }
  if public != published {
    return Err(stale());
  }
  let current_mode = public.then_some(mode);
  let next = action.next(current_mode)?;
  let review = Review {
    account_id: actor.to_owned(),
    workspace_id: workspace.to_owned(),
    doc_id: doc.to_owned(),
    action,
    current_mode,
    revision: target.revision,
    permission_generation,
    reviewed_at: expected.as_ref().map_or(target.clock, |r| r.reviewed_at),
  };
  let Some(expected) = expected else {
    return Ok(json!({"review":review,"sharedTitle":target.shared_title}));
  };
  if expected != review || !matches!(target.clock.checked_sub(review.reviewed_at), Some(0..=120000)) {
    return Err(stale());
  }
  write_published(tx, workspace, doc, next.unwrap_or(0), next.is_some()).await
}

#[cfg(test)]
mod tests {
  use super::Action::*;

  #[test]
  fn link_actions_require_exact_prior_modes() {
    for (action, prior, next) in [
      (PublishPage, None, Some(0)),
      (PublishEdgeless, None, Some(1)),
      (ChangePage, Some(1), Some(0)),
      (ChangeEdgeless, Some(0), Some(1)),
    ] {
      for mode in [None, Some(0), Some(1), Some(-1), Some(2)] {
        assert_eq!(action.next(mode).ok(), (prior == mode).then_some(next));
      }
    }
    for mode in [None, Some(-1), Some(2)] {
      assert!(Revoke.next(mode).is_err());
      assert!(Copy.next(mode).is_err());
    }
    for mode in [Some(0), Some(1)] {
      assert_eq!(Revoke.next(mode).unwrap(), None);
      assert_eq!(Copy.next(mode).unwrap(), mode);
    }
  }
}
