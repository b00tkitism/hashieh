//! Sensitive changes after a user review. The date of the Trash entry and the
//! document revision are independent: a trashed document can still change.
//! Call only while holding the storage, document and permission locks.
use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use chrono::{DateTime, Utc};
use napi::bindgen_prelude::Buffer;
use serde::{Deserialize, Serialize};
use serde_json::{Value as JsonValue, json};
use sqlx::{Postgres, Transaction};
use y_octo::{Any, Doc, Value};

use super::{DocLifecycle, append_updates_in, validate_doc_updates};
use crate::runtime::{
  RuntimeError, RuntimeResult,
  storage_runtime::{CurrentDoc, load_current_doc_bounded_in, merge_current_doc_with_limits},
};

pub(super) enum Decision {
  Review(serde_json::Value),
  /// The shared note list, if present, must be updated in the same commit.
  Commit(Option<Vec<u8>>),
}

pub(super) fn stale() -> RuntimeError {
  RuntimeError::invalid_input("doc_revision_conflict")
}

fn field(page: &Value, key: &str) -> Option<Any> {
  match page {
    Value::Map(map) => map.get(key)?.to_any(),
    Value::Any(Any::Object(object)) => object.get(key).cloned(),
    _ => None,
  }
}

struct SharedEntry {
  trashed_at: Option<i64>,
  title: String,
  update: Option<Vec<u8>>,
}

fn decode_shared(root: &[u8]) -> RuntimeResult<Doc> {
  let doc = Doc::try_from_binary_v1_with_limits(root, &y_octo::ReadLimits::default())
    .map_err(|_| RuntimeError::invalid_state("note_list_unavailable"))?;
  if doc.has_pending_updates() {
    return Err(RuntimeError::invalid_state("note_list_unavailable"));
  }
  Ok(doc)
}

async fn shared_root(tx: &mut Transaction<'_, Postgres>, workspace: &str) -> RuntimeResult<Option<CurrentDoc>> {
  let limits = y_octo::ReadLimits::default();
  let (snapshot, updates) = load_current_doc_bounded_in(
    tx,
    workspace,
    workspace,
    limits.max_input_bytes.min(16 * 1024 * 1024) as i64,
    32768,
  )
  .await?;
  merge_current_doc_with_limits(snapshot, updates, &limits)
}

/// Read the shared index once for a whole inbox query. A duplicate page,
/// ambiguous legacy alias or invalid trash marker cannot authorize a target.
pub(super) async fn shared_active_ids(
  tx: &mut Transaction<'_, Postgres>,
  workspace: &str,
) -> RuntimeResult<std::collections::BTreeSet<String>> {
  let Some(root) = shared_root(tx, workspace).await? else {
    return Ok(Default::default());
  };
  let slot = crate::doc::try_validation_slot().map_err(|_| RuntimeError::CurrentDocLimit)?;
  crate::blocking::spawn(slot, move || {
    let doc = decode_shared(&root.blob)?;
    let mut ids = std::collections::BTreeSet::new();
    let mut ambiguous = std::collections::BTreeSet::new();
    let spaces = doc.get_or_create_map("spaces").map_err(|_| stale())?;
    for (key, value) in spaces.iter() {
      if let Value::Doc(subdoc) = value
        && key != subdoc.guid()
      {
        ambiguous.insert(key.to_string());
        ambiguous.insert(subdoc.guid().to_string());
      }
    }
    let meta = doc.get_or_create_map("meta").map_err(|_| stale())?;
    if let Some(Value::Array(pages)) = meta.get("pages") {
      for page in pages.iter() {
        if let Some(Any::String(id)) = field(&page, "id")
          && (!ids.insert(id.clone()) || !matches!(field(&page, "trash"), None | Some(Any::False)))
        {
          ambiguous.insert(id);
        }
      }
    }
    ids.retain(|id| !ambiguous.contains(id));
    Ok(ids)
  })
  .await
  .map_err(|_| stale())?
}

fn shared_entry(root: &[u8], id: &str, remove: bool) -> RuntimeResult<SharedEntry> {
  let doc = decode_shared(root)?;
  // An old logical ID can name a different physical document. Never
  // resolve a review by guessing which of two records the user saw.
  let spaces = doc.get_or_create_map("spaces").map_err(|_| stale())?;
  for (key, value) in spaces.iter() {
    if let Value::Doc(subdoc) = value
      && (key == id) != (subdoc.guid() == id)
    {
      return Err(stale());
    }
  }
  let meta = doc.get_or_create_map("meta").map_err(|_| stale())?;
  let Some(Value::Array(mut pages)) = meta.get("pages") else {
    return Err(stale());
  };
  let mut found = None;
  for (index, page) in pages.iter().enumerate() {
    if !matches!(field(&page,"id"),Some(Any::String(key)) if key == id) {
      continue;
    }
    if found.is_some() {
      return Err(stale());
    }
    let trashed = match field(&page, "trash") {
      Some(Any::True) => true,
      Some(Any::False) | None => false,
      _ => return Err(stale()),
    };
    let time = if trashed {
      let time = match field(&page, "trashDate") {
        Some(Any::Integer(date)) => i64::from(date),
        Some(Any::Float64(date)) if date.0.fract() == 0.0 => date.0 as i64,
        Some(Any::Float32(date)) if date.0.fract() == 0.0 => date.0 as i64,
        _ => return Err(stale()),
      };
      if time <= 0 || DateTime::from_timestamp_millis(time).is_none() {
        return Err(stale());
      }
      Some(time)
    } else if remove {
      return Err(stale());
    } else {
      None
    };
    let title = match field(&page, "title") {
      Some(Any::String(value)) if value.len() <= 65536 => value.to_string(),
      None => String::new(),
      _ => return Err(stale()),
    };
    found = Some((index as u64, time, title));
  }
  let (index, trashed_at, title) = found.ok_or_else(stale)?;
  let update = if remove {
    let before = doc.get_state_vector();
    pages.remove(index, 1).map_err(|_| stale())?;
    Some(doc.encode_state_as_update_v1(&before).map_err(|_| stale())?)
  } else {
    None
  };
  Ok(SharedEntry {
    trashed_at,
    title,
    update,
  })
}

// The native bridge may encode a JavaScript millisecond timestamp as
// a floating-point JSON number. Only accept exact, in-range integers.
fn millis<E: serde::de::Error>(value: f64) -> Result<i64, E> {
  if (1.0..=8_640_000_000_000_000.0).contains(&value) && value.fract() == 0.0 {
    Ok(value as i64)
  } else {
    Err(E::custom("invalid review timestamp"))
  }
}

pub(super) fn timestamp<'de, D: serde::Deserializer<'de>>(input: D) -> Result<i64, D::Error> {
  millis(f64::deserialize(input)?)
}

pub(super) fn optional_timestamp<'de, D: serde::Deserializer<'de>>(input: D) -> Result<Option<i64>, D::Error> {
  Option::<f64>::deserialize(input)?.map(millis).transpose()
}

#[derive(PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in super::super) struct Revision {
  #[serde(deserialize_with = "timestamp")]
  pub(super) updated_at: i64,
  #[serde(deserialize_with = "optional_timestamp")]
  pub(super) root_updated_at: Option<i64>,
  #[serde(deserialize_with = "optional_timestamp")]
  pub(super) lifecycle_updated_at: Option<i64>,
  #[serde(deserialize_with = "optional_timestamp")]
  pub(super) trashed_at: Option<i64>,
}

/// Lock an ordinary note and its workspace index in the same order as
/// the document writer. Acquire domain and permission locks afterwards.
pub(super) async fn lock(tx: &mut Transaction<'_, Postgres>, workspace: &str, doc: &str) -> RuntimeResult<bool> {
  if !super::is_ordinary_workspace_doc(workspace, doc) {
    return Err(RuntimeError::invalid_input("domain_permission_denied"));
  }
  super::lock_workspace_storage_shared(tx, workspace).await?;
  let shared_list = !crate::runtime::workspace_lifecycle_active_in(tx).await?;
  if shared_list && workspace < doc {
    super::lock_workspace_doc_update(tx, workspace, workspace).await?;
  }
  super::lock_workspace_doc_update(tx, workspace, doc).await?;
  if shared_list && doc < workspace {
    super::lock_workspace_doc_update(tx, workspace, workspace).await?;
  }
  Ok(shared_list)
}

pub(super) struct Target {
  pub(super) revision: Revision,
  pub(super) clock: i64,
  pub(super) shared_title: Option<String>,
  root_update: Option<Vec<u8>>,
}

pub(super) async fn load(
  tx: &mut Transaction<'_, Postgres>,
  workspace_id: &str,
  id: &str,
  shared_list: bool,
  remove: bool,
) -> RuntimeResult<Target> {
  // Protocol 1 stores Trash in the shared Yjs list. Read one bounded
  // workspace index, never individual note bodies. Protocol 2 needs no list.
  let (root_time, entry) = if shared_list {
    let root = shared_root(tx, workspace_id).await?.ok_or_else(stale)?;
    let entry = shared_entry(&root.blob, id, remove)?;
    (Some(root.updated_at.timestamp_millis()), Some(entry))
  } else {
    (None, None)
  };
  let lifecycle: Option<(Option<String>, Option<DateTime<Utc>>)> = sqlx::query_as(
    "SELECT lifecycle_state::text, lifecycle_changed_at FROM workspace_pages WHERE workspace_id=$1 AND page_id=$2 FOR UPDATE",
  )
  .bind(workspace_id)
  .bind(id)
  .fetch_optional(&mut **tx)
  .await
  .map_err(|error| RuntimeError::database("lock reviewed note lifecycle", error))?;
  let (state, changed) = lifecycle.unwrap_or_default();
  let lifecycle_updated_at = changed.map(|t| t.timestamp_millis());
  let trashed_at = match (state.as_deref(), entry.as_ref()) {
    (Some("trashed"), None) => Some(lifecycle_updated_at.ok_or_else(stale)?),
    (None, Some(item)) => item.trashed_at,
    (None, None) => None,
    // A tombstone or a mix of the two lifecycle protocols is not reviewable.
    _ => return Err(stale()),
  };
  let (doc_time, clock): (Option<DateTime<Utc>>, DateTime<Utc>) = sqlx::query_as(
    "SELECT (SELECT max(ts) FROM (SELECT updated_at AS ts FROM snapshots WHERE workspace_id=$1 AND guid=$2 UNION ALL \
     SELECT max(created_at) AS ts FROM updates WHERE workspace_id=$1 AND guid=$2) timestamps), clock_timestamp()",
  )
  .bind(workspace_id)
  .bind(id)
  .fetch_one(&mut **tx)
  .await
  .map_err(|error| RuntimeError::database("check reviewed note revision", error))?;
  let (shared_title, root_update) = match entry {
    Some(item) => (Some(item.title), item.update),
    None => (None, None),
  };
  Ok(Target {
    revision: Revision {
      updated_at: doc_time.ok_or_else(stale)?.timestamp_millis(),
      root_updated_at: root_time,
      lifecycle_updated_at,
      trashed_at,
    },
    clock: clock.timestamp_millis(),
    shared_title,
    root_update,
  })
}

pub(super) async fn check(
  tx: &mut Transaction<'_, Postgres>,
  workspace_id: &str,
  id: &str,
  lifecycle: DocLifecycle,
  shared_list: bool,
) -> RuntimeResult<Decision> {
  let preview = matches!(lifecycle, DocLifecycle::ReviewDeletion);
  let target = load(tx, workspace_id, id, shared_list, !preview).await?;
  let updated = target.revision.updated_at;
  let mark = target.revision.trashed_at.ok_or_else(stale)?;
  let root_time = target.revision.root_updated_at;
  if preview {
    return Ok(Decision::Review(json!({
      "sharedTitle":target.shared_title,
      "updatedAt":updated, "trashedAt":mark, "rootUpdatedAt":root_time, "reviewedAt":target.clock
    })));
  }
  let DocLifecycle::DeleteTrashed {
    trashed_at,
    updated_at,
    reviewed_at,
    root_updated_at,
  } = lifecycle
  else {
    return Err(stale());
  };
  if updated != updated_at.timestamp_millis()
    || mark != trashed_at.timestamp_millis()
    || root_time != root_updated_at.map(|t| t.timestamp_millis())
    || !(0..=120000).contains(&(target.clock - reviewed_at.timestamp_millis()))
  {
    return Err(stale());
  }
  Ok(Decision::Commit(target.root_update))
}

pub(super) const MAX_BYTES: i64 = 8 * 1024 * 1024;
const MAX_UPDATES: i64 = 32768;
pub(super) struct Loaded {
  pub(super) current: CurrentDoc,
  room: usize,
}

impl Loaded {
  pub(super) fn check_append(&self, delta: &[u8]) -> RuntimeResult<()> {
    if delta.len() > self.room {
      return Err(RuntimeError::CurrentDocLimit);
    }
    Ok(())
  }
}

pub(super) async fn current(tx: &mut Transaction<'_, Postgres>, workspace: &str, doc: &str) -> RuntimeResult<Loaded> {
  let (snapshot, updates) = load_current_doc_bounded_in(tx, workspace, doc, MAX_BYTES, MAX_UPDATES).await?;
  let used = snapshot.as_ref().map_or(0, |row| row.blob.len()) + updates.iter().map(|u| u.blob.len()).sum::<usize>();
  let count = updates.len();
  let limits = y_octo::ReadLimits {
    max_input_bytes: MAX_BYTES as usize,
    ..Default::default()
  };
  let current = merge_current_doc_with_limits(snapshot, updates, &limits)?.ok_or_else(stale)?;
  if current.blob.len() > MAX_BYTES as usize {
    return Err(RuntimeError::CurrentDocLimit);
  }
  let room = if count >= MAX_UPDATES as usize {
    0
  } else {
    (MAX_BYTES as usize).saturating_sub(used.max(current.blob.len()))
  };
  Ok(Loaded { current, room })
}

pub(super) async fn append(
  tx: &mut Transaction<'_, Postgres>,
  embedding_schema_ready: bool,
  workspace: &str,
  doc: &str,
  actor: &str,
  delta: Vec<u8>,
) -> RuntimeResult<JsonValue> {
  let encoded = BASE64.encode(&delta);
  let updates = vec![Buffer::from(delta)];
  validate_doc_updates(&updates, doc == workspace).await?;
  let time = append_updates_in(tx, embedding_schema_ready, workspace, doc, updates, Some(actor)).await?;
  // Recheck the actual merged result before committing the write. A
  // failure rolls the entire transaction back, including side effects.
  current(tx, workspace, doc).await?;
  Ok(json!({"timestamp":time,"data":encoded}))
}
