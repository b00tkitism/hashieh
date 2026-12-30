use sqlx::{PgPool, Postgres, Transaction};

use super::{
  Result, RuntimeError, RuntimeWorkspaceInviteLinkRecord, WORKSPACE_INVITE_LINK_ID_PURPOSE,
  WORKSPACE_INVITE_LINK_WORKSPACE_PURPOSE,
  dto::{RuntimeStateInsertPayload, RuntimeStatePayloadRow, RuntimeStateRows},
  token_hash,
};

pub(super) async fn get_by_workspace(
  rows: &RuntimeStateRows,
  workspace_id: String,
) -> Result<Option<RuntimeWorkspaceInviteLinkRecord>> {
  get_by_key(rows, WORKSPACE_INVITE_LINK_WORKSPACE_PURPOSE, &workspace_id).await
}

pub(super) async fn get_by_invite_id(
  rows: &RuntimeStateRows,
  invite_id: String,
) -> Result<Option<RuntimeWorkspaceInviteLinkRecord>> {
  get_by_key(rows, WORKSPACE_INVITE_LINK_ID_PURPOSE, &invite_id).await
}

const REVISION: &str = "workspace_invite_link:revision";

/// Both the normal app and a reviewed request use this writer. Access to
/// the forward and reverse entries is serialized per workspace, including
/// the no-link case. A failure at any point leaves the old pair intact.
pub(in crate::runtime::backend_runtime) struct LockedLink {
  rows: RuntimeStateRows,
  workspace_id: String,
  pub(in crate::runtime::backend_runtime) current: Option<RuntimeWorkspaceInviteLinkRecord>,
  pub(in crate::runtime::backend_runtime) revision: String,
}

impl LockedLink {
  pub(in crate::runtime::backend_runtime) async fn load(
    pool: PgPool,
    tx: &mut Transaction<'_, Postgres>,
    workspace_id: &str,
  ) -> Result<Self> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
      .bind(workspace_id)
      .execute(&mut **tx)
      .await
      .map_err(|err| RuntimeError::database("lock workspace invitation link", err))?;
    let rows = RuntimeStateRows::new(pool);
    let current = get_by_key_in_tx(&rows, tx, WORKSPACE_INVITE_LINK_WORKSPACE_PURPOSE, workspace_id).await?;
    let revision = rows
      .active_payload_with_expires_for_update_in_tx(tx, REVISION, workspace_id, "read invitation link revision")
      .await?
      .map(|r| {
        r.payload
          .as_str()
          .map(str::to_owned)
          .ok_or_else(|| RuntimeError::invalid_state("invalid link revision"))
      })
      .transpose()?
      .unwrap_or_default();
    Ok(Self {
      rows,
      workspace_id: workspace_id.to_string(),
      current,
      revision,
    })
  }

  /// Rotate the revision even on revocation. A generate/revoke round trip
  /// cannot turn a previous approval for an empty slot into a valid one.
  async fn changed(&mut self, tx: &mut Transaction<'_, Postgres>) -> Result<()> {
    self.revision = uuid::Uuid::new_v4().simple().to_string();
    sqlx::query(
      "INSERT INTO runtime_states(purpose,token_hash,lookup_key,payload,expires_at) \
       VALUES($1,$2,$3,to_jsonb($4::text),clock_timestamp()+INTERVAL '31 days') \
       ON CONFLICT(purpose,token_hash) DO UPDATE SET payload=EXCLUDED.payload, \
       expires_at=EXCLUDED.expires_at, consumed_at=NULL",
    )
    .bind(REVISION)
    .bind(token_hash(&self.workspace_id))
    .bind(&self.workspace_id)
    .bind(&self.revision)
    .execute(&mut **tx)
    .await
    .map_err(|e| RuntimeError::database("update invitation link revision", e))?;
    Ok(())
  }

  pub(in crate::runtime::backend_runtime) async fn remove(
    &mut self,
    tx: &mut Transaction<'_, Postgres>,
  ) -> Result<bool> {
    let Some(existing) = self.current.take() else {
      return Ok(false);
    };
    for (purpose, key) in [
      (WORKSPACE_INVITE_LINK_WORKSPACE_PURPOSE, &self.workspace_id),
      (WORKSPACE_INVITE_LINK_ID_PURPOSE, &existing.invite_id),
    ] {
      self
        .rows
        .delete_by_key_in_tx(tx, purpose, key, "revoke workspace invitation link")
        .await?;
    }
    self.changed(tx).await?;
    Ok(true)
  }

  pub(in crate::runtime::backend_runtime) async fn insert(
    &mut self,
    tx: &mut Transaction<'_, Postgres>,
    invite_id: String,
    inviter_user_id: String,
    ttl_ms: i64,
  ) -> Result<()> {
    self.insert_until(tx, invite_id, inviter_user_id, ttl_ms, None).await
  }

  /// Migrate a still-valid cache pair at most once. The durable revision
  /// outlives every possible old link (30 days). Redis cleanup can fail
  /// without ever making an old address valid after revocation.
  pub(in crate::runtime::backend_runtime) async fn adopt(
    &mut self,
    tx: &mut Transaction<'_, Postgres>,
    invite_id: String,
    inviter_user_id: String,
    expires_at: i64,
  ) -> Result<()> {
    if self.current.is_some() || !self.revision.is_empty() {
      return Ok(());
    }
    let now: chrono::DateTime<chrono::Utc> = sqlx::query_scalar("SELECT clock_timestamp()")
      .fetch_one(&mut **tx)
      .await
      .map_err(|e| RuntimeError::database("read invitation migration time", e))?;
    let ttl = expires_at.saturating_sub(now.timestamp_millis());
    if ttl <= 0 {
      return Ok(());
    }
    // Allow a small server clock difference, never a longer duration.
    // Fail without consuming the source pair if the clocks are too far apart.
    if ttl > 2_592_300_000 {
      return Err(RuntimeError::invalid_state("invalid_invitation_deadline"));
    }
    let ttl = ttl.min(2_592_000_000);
    self
      .insert_until(tx, invite_id, inviter_user_id, ttl, Some(expires_at))
      .await
  }

  async fn insert_until(
    &mut self,
    tx: &mut Transaction<'_, Postgres>,
    invite_id: String,
    inviter_user_id: String,
    ttl_ms: i64,
    deadline_ms: Option<i64>,
  ) -> Result<()> {
    if ttl_ms <= 0 || self.current.is_some() {
      return Err(RuntimeError::invalid_input("invalid invitation link creation"));
    }
    let payload =
      serde_json::json!({"workspaceId":self.workspace_id,"inviteId":invite_id,"inviterUserId":inviter_user_id});
    let expires_at_ms = self
      .rows
      .upsert_expired_or_consumed_payload_returning_expires_in_tx(
        tx,
        RuntimeStateInsertPayload {
          purpose: WORKSPACE_INVITE_LINK_WORKSPACE_PURPOSE,
          token: &self.workspace_id,
          lookup_key: &self.workspace_id,
          payload: &payload,
          ttl_ms,
          context: "create workspace invitation link",
        },
        deadline_ms,
      )
      .await?
      .ok_or_else(|| RuntimeError::invalid_state("invitation link changed"))?;
    // Use the same timestamp for the two records, even if the transaction
    // had to wait for a contended workspace lock.
    let inserted = sqlx::query(
      "INSERT INTO runtime_states(purpose,token_hash,lookup_key,payload,expires_at) \
       SELECT $1,$2,$3,payload,expires_at FROM runtime_states WHERE purpose=$4 AND token_hash=$5",
    )
    .bind(WORKSPACE_INVITE_LINK_ID_PURPOSE)
    .bind(token_hash(&invite_id))
    .bind(&invite_id)
    .bind(WORKSPACE_INVITE_LINK_WORKSPACE_PURPOSE)
    .bind(token_hash(&self.workspace_id))
    .execute(&mut **tx)
    .await
    .map_err(|e| RuntimeError::database("create invitation link lookup", e))?;
    if inserted.rows_affected() != 1 {
      return Err(RuntimeError::invalid_state("missing invitation link"));
    }
    self.current = Some(RuntimeWorkspaceInviteLinkRecord {
      workspace_id: self.workspace_id.clone(),
      invite_id,
      inviter_user_id,
      expires_at_ms,
    });
    self.changed(tx).await
  }
}

pub(super) async fn create(
  rows: &RuntimeStateRows,
  workspace_id: String,
  invite_id: String,
  inviter_user_id: String,
  ttl_ms: i64,
) -> Result<RuntimeWorkspaceInviteLinkRecord> {
  if ttl_ms <= 0 {
    return Err(RuntimeError::invalid_input(
      "workspace invite link ttl must be positive",
    ));
  }
  let mut tx = rows.begin("create workspace invitation link").await?;
  let mut state = LockedLink::load(rows.pool.clone(), &mut tx, &workspace_id).await?;
  if state.current.is_none() {
    state.insert(&mut tx, invite_id, inviter_user_id, ttl_ms).await?;
  }
  let current = state
    .current
    .ok_or_else(|| RuntimeError::invalid_state("missing invitation link"))?;
  tx.commit()
    .await
    .map_err(|err| RuntimeError::database("commit workspace invitation link", err))?;
  Ok(current)
}

pub(super) async fn revoke(rows: &RuntimeStateRows, workspace_id: String) -> Result<bool> {
  let mut tx = rows.begin("revoke workspace invitation link").await?;
  let mut state = LockedLink::load(rows.pool.clone(), &mut tx, &workspace_id).await?;
  let deleted = state.remove(&mut tx).await?;
  tx.commit()
    .await
    .map_err(|err| RuntimeError::database("commit invitation link revocation", err))?;
  Ok(deleted)
}

/// Recheck at seat reservation or activation, not just when resolving a URL.
/// Lock the same forward entry through commit to serialize with renewal.
pub(in crate::runtime::backend_runtime) async fn require_active(
  tx: &mut Transaction<'_, Postgres>,
  workspace: &str,
  invite_id: &str,
) -> Result<()> {
  let active: Option<bool> = sqlx::query_scalar(
    "SELECT true FROM runtime_states WHERE purpose=$1 AND token_hash=$2 AND \
     payload->>'inviteId'=$3 AND consumed_at IS NULL AND expires_at>clock_timestamp() FOR SHARE",
  )
  .bind(WORKSPACE_INVITE_LINK_WORKSPACE_PURPOSE)
  .bind(token_hash(workspace))
  .bind(invite_id)
  .fetch_optional(&mut **tx)
  .await
  .map_err(|err| RuntimeError::database("verify current invitation link", err))?;
  if active.is_none() {
    return Err(RuntimeError::invalid_input("workspace_invitation_invalid"));
  }
  Ok(())
}

async fn get_by_key(
  rows: &RuntimeStateRows,
  purpose: &str,
  key: &str,
) -> Result<Option<RuntimeWorkspaceInviteLinkRecord>> {
  rows
    .active_payload_with_expires(purpose, key, "RuntimeState workspace invite link get")
    .await?
    .map(record_from_row)
    .transpose()
}

async fn get_by_key_in_tx(
  rows: &RuntimeStateRows,
  tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
  purpose: &str,
  key: &str,
) -> Result<Option<RuntimeWorkspaceInviteLinkRecord>> {
  rows
    .active_payload_with_expires_for_update_in_tx(tx, purpose, key, "RuntimeState workspace invite link get")
    .await?
    .map(record_from_row)
    .transpose()
}

fn record_from_row(row: RuntimeStatePayloadRow) -> Result<RuntimeWorkspaceInviteLinkRecord> {
  Ok(RuntimeWorkspaceInviteLinkRecord {
    workspace_id: row
      .payload
      .get("workspaceId")
      .and_then(serde_json::Value::as_str)
      .ok_or_else(|| RuntimeError::invalid_state("RuntimeState workspace invite link payload missing workspaceId"))?
      .to_string(),
    invite_id: row
      .payload
      .get("inviteId")
      .and_then(serde_json::Value::as_str)
      .ok_or_else(|| RuntimeError::invalid_state("RuntimeState workspace invite link payload missing inviteId"))?
      .to_string(),
    inviter_user_id: row
      .payload
      .get("inviterUserId")
      .and_then(serde_json::Value::as_str)
      .ok_or_else(|| RuntimeError::invalid_state("RuntimeState workspace invite link payload missing inviterUserId"))?
      .to_string(),
    expires_at_ms: row.expires_at_ms,
  })
}

#[cfg(test)]
mod tests {
  use super::*;

  #[tokio::test]
  async fn cleanup_skips_a_locked_expired_entry_that_is_being_replaced() {
    let _guard = crate::runtime::migrations::DATABASE_TEST_LOCK.lock().await;
    let Some(url) = std::env::var("DATABASE_URL").ok() else {
      return;
    };
    let pool = sqlx::PgPool::connect(&url).await.unwrap();
    crate::runtime::migrations::migrate_runtime_tables(&pool).await.unwrap();
    let rows = RuntimeStateRows::new(pool.clone());
    let id = || uuid::Uuid::new_v4().simple().to_string();
    let (ws, first, second, actor) = (id(), id(), id(), id());
    create(&rows, ws.clone(), first.clone(), actor.clone(), 60_000)
      .await
      .unwrap();
    sqlx::query("UPDATE runtime_states SET expires_at=now()-INTERVAL '1 day' WHERE lookup_key IN ($1,$2)")
      .bind(&ws)
      .bind(&first)
      .execute(&pool)
      .await
      .unwrap();
    let mut tx = pool.begin().await.unwrap();
    let mut link = LockedLink::load(pool.clone(), &mut tx, &ws).await.unwrap();
    link.insert(&mut tx, second.clone(), actor, 60_000).await.unwrap();
    let scan = rows.cleanup_expired_or_consumed(1_000, "test cleanup");
    tokio::pin!(scan);
    let sweep = tokio::time::timeout(std::time::Duration::from_secs(1), &mut scan).await;
    tx.commit().await.unwrap();
    let skipped = match sweep {
      Ok(count) => {
        count.unwrap();
        true
      }
      Err(_) => {
        scan.await.unwrap();
        false
      }
    };
    let current = get_by_workspace(&rows, ws.clone()).await.unwrap();
    assert_eq!(current.map(|entry| entry.invite_id), Some(second));
    assert!(skipped, "cleanup waited for a live writer");
    assert!(revoke(&rows, ws).await.unwrap());
  }

  #[tokio::test]
  async fn a_failed_rotation_preserves_the_original_pair_and_a_successful_one_invalidates_it() {
    let _guard = crate::runtime::migrations::DATABASE_TEST_LOCK.lock().await;
    let Some(url) = std::env::var("DATABASE_URL").ok() else {
      return;
    };
    let pool = sqlx::PgPool::connect(&url).await.unwrap();
    crate::runtime::migrations::migrate_runtime_tables(&pool).await.unwrap();
    let rows = RuntimeStateRows::new(pool.clone());
    let id = || uuid::Uuid::new_v4().simple().to_string();
    let (ws, other, first, blocked, second, actor) = (id(), id(), id(), id(), id(), id());
    let one = create(&rows, ws.clone(), first.clone(), actor.clone(), 60_000)
      .await
      .unwrap();
    create(&rows, other.clone(), blocked.clone(), actor.clone(), 60_000)
      .await
      .unwrap();
    // Simulate a collision on the reverse lookup, after the old pair was
    // removed and the replacement's forward record was inserted.
    let mut tx = pool.begin().await.unwrap();
    let mut state = LockedLink::load(pool.clone(), &mut tx, &ws).await.unwrap();
    let revision = state.revision.clone();
    assert!(state.remove(&mut tx).await.unwrap());
    assert!(
      state
        .insert(&mut tx, blocked.clone(), actor.clone(), 60_000)
        .await
        .is_err()
    );
    tx.rollback().await.unwrap();
    assert_eq!(
      get_by_workspace(&rows, ws.clone()).await.unwrap().unwrap().invite_id,
      first
    );
    assert_eq!(
      get_by_invite_id(&rows, first.clone())
        .await
        .unwrap()
        .unwrap()
        .expires_at_ms,
      one.expires_at_ms
    );
    assert_eq!(
      get_by_invite_id(&rows, blocked.clone())
        .await
        .unwrap()
        .unwrap()
        .workspace_id,
      other
    );
    let mut tx = pool.begin().await.unwrap();
    let mut state = LockedLink::load(pool.clone(), &mut tx, &ws).await.unwrap();
    assert_eq!(revision, state.revision);
    assert!(state.remove(&mut tx).await.unwrap());
    state.insert(&mut tx, second.clone(), actor, 60_000).await.unwrap();
    assert_ne!(revision, state.revision);
    tx.commit().await.unwrap();
    assert!(get_by_invite_id(&rows, first.clone()).await.unwrap().is_none());
    assert_eq!(
      get_by_invite_id(&rows, second.clone())
        .await
        .unwrap()
        .unwrap()
        .workspace_id,
      ws
    );
    let mut acceptance = pool.begin().await.unwrap();
    assert!(require_active(&mut acceptance, &ws, &first).await.is_err());
    require_active(&mut acceptance, &ws, &second).await.unwrap();
    let later = tokio::spawn({
      let rows = rows.clone();
      let ws = ws.clone();
      async move { revoke(&rows, ws).await.unwrap() }
    });
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert!(!later.is_finished());
    acceptance.commit().await.unwrap();
    assert!(later.await.unwrap());
    let mut tx = pool.begin().await.unwrap();
    assert!(require_active(&mut tx, &ws, &second).await.is_err());
    tx.rollback().await.unwrap();
    assert!(get_by_invite_id(&rows, second).await.unwrap().is_none());
    assert!(get_by_workspace(&rows, ws).await.unwrap().is_none());
    assert!(revoke(&rows, other).await.unwrap());
  }
}
