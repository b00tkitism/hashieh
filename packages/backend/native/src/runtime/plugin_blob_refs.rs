//! Files that plugins still need. AFFiNE's own parser only knows the files of
//! image and attachment blocks and the workspace avatar, so without this the
//! server deletes every other file after the grace period and never lists it for
//! download.
//!
//! The client writes the references: see `plugin-host/src/blob-refs.ts`. Change
//! the format and the rules in both places, and raise
//! `PLUGIN_PARSER_VERSION` in `doc_blob_refs.rs` so that old results cannot
//! authorize a deletion.

use std::collections::BTreeSet;

use affine_doc_loader::BlobRef;
use y_octo::{ReadAny, ReadDoc, ReadMap, ReadValue};

use super::{BlobRefProjectionError, MAX_SOURCE_BINARY_BYTES};

// Followed by the block ID. Keys are `<plugin id>$<entry>:<blob key>`. One
// plugin can have several entries for a file, and any of them keeps it.
const BLOCK_REFS: &str = "ext:$blobs:";
const WORKSPACE_REFS: &str = "plugin:$blobs";
const SETTINGS: &str = "plugin-settings";
const MAX_REFS: usize = 10_000;
const MAX_KEY_BYTES: usize = 1_024;

/// The files plugins need in one document. Fails if the document cannot be read
/// completely, so that a gap never looks like a missing reference.
pub(in crate::runtime) fn document_blob_refs(blob: Vec<u8>) -> Result<Vec<BlobRef>, BlobRefProjectionError> {
  check_size(&blob)?;
  let doc = ReadDoc::from_full_update_v1(blob).map_err(|error| match error {
    y_octo::ReadError::ResourceLimit(_) => BlobRefProjectionError::Unsupported,
    y_octo::ReadError::IncompleteSnapshot(_) => BlobRefProjectionError::PendingDependency,
    y_octo::ReadError::InvalidUpdate(_) => BlobRefProjectionError::InvalidBinary,
  })?;
  within_limit(collect(&doc))
}

/// The files plugins need for the workspace as a whole. Old workspaces can have
/// a permanently incomplete root document, which only matters here if the
/// missing part could belong to a plugin.
pub(in crate::runtime) fn workspace_blob_refs(blob: Vec<u8>) -> Result<Vec<BlobRef>, BlobRefProjectionError> {
  check_size(&blob)?;
  // Update V1 stores root names as plain UTF-8. Most workspaces stop here.
  if !mentions_plugins(&blob) {
    return Ok(Vec::new());
  }
  let doc = read_workspace(blob)?;
  if doc.is_incomplete() {
    return Err(BlobRefProjectionError::PendingDependency);
  }
  within_limit(collect(&doc))
}

/// The files plugins need, for readers of the document. A failure here must not
/// take away the images of the document, so it only leaves out plugin files.
pub(in crate::runtime) fn readable_blob_keys(blob: Vec<u8>, workspace_root: bool) -> Vec<Box<str>> {
  if check_size(&blob).is_err() || (workspace_root && !mentions_plugins(&blob)) {
    return Vec::new();
  }
  let doc = if workspace_root {
    read_workspace(blob).ok()
  } else {
    ReadDoc::from_full_update_v1(blob).ok()
  };
  let Some(doc) = doc else {
    return Vec::new();
  };
  let keys = collect(&doc)
    .into_iter()
    .map(|reference| reference.blob_key.into_boxed_str())
    .collect::<BTreeSet<_>>();
  keys.into_iter().take(MAX_REFS).collect()
}

fn check_size(blob: &[u8]) -> Result<(), BlobRefProjectionError> {
  if blob.len() > MAX_SOURCE_BINARY_BYTES {
    return Err(BlobRefProjectionError::SourceTooLarge);
  }
  Ok(())
}

fn within_limit(refs: Vec<BlobRef>) -> Result<Vec<BlobRef>, BlobRefProjectionError> {
  if refs.len() > MAX_REFS {
    return Err(BlobRefProjectionError::RefCountTooLarge);
  }
  Ok(refs)
}

fn mentions_plugins(blob: &[u8]) -> bool {
  blob.windows(7).any(|bytes| bytes == b"plugin:" || bytes == b"plugin-")
}

fn read_workspace(blob: Vec<u8>) -> Result<ReadDoc, BlobRefProjectionError> {
  ReadDoc::from_update_v1_with_limits(blob, crate::doc::WORKSPACE_LIFECYCLE_MIGRATION_READ_LIMITS).map_err(|error| {
    match error {
      y_octo::ReadError::ResourceLimit(_) => BlobRefProjectionError::Unsupported,
      _ => BlobRefProjectionError::InvalidBinary,
    }
  })
}

fn collect(doc: &ReadDoc) -> Vec<BlobRef> {
  let blocks = doc.map("blocks");
  // Thousands of records can name one file. That is still one reference.
  let mut refs = BTreeSet::new();
  let mut push = |key: &str, block_id: &str, flavour: &str| {
    refs.insert((key.to_string(), block_id.to_string(), flavour.to_string()));
  };
  for name in doc.root_names() {
    let Some(root) = doc.map(name) else {
      continue;
    };
    let held = if name == WORKSPACE_REFS {
      Some("workspace")
    } else {
      name.strip_prefix(BLOCK_REFS)
    };
    if let Some(block_id) = held {
      // The references of a deleted block can remain, so that Redo finds them.
      if name != WORKSPACE_REFS && !blocks.is_some_and(|blocks| blocks.contains_key(block_id)) {
        continue;
      }
      for key in root.keys() {
        if let Some((_, key)) = key.split_once(':')
          && !key.is_empty()
          && key.len() <= MAX_KEY_BYTES
        {
          push(key, block_id, "plugin:reference");
        }
      }
    } else if name.starts_with("ext:") || name.starts_with("plugin:") || name == SETTINGS {
      // Plugins that do not hold their files must not lose them.
      visit_map(root, &mut |text| {
        if is_file_key(text) {
          push(text, name, "plugin:value");
        }
      });
    }
  }
  if let Some(blocks) = blocks {
    for (block_id, block) in blocks.iter() {
      let Some(block) = block.as_map() else {
        continue;
      };
      let flavour = block.get("sys:flavour").and_then(|value| value.as_any()?.as_str());
      if flavour.is_none_or(|flavour| flavour.starts_with("affine:")) {
        continue;
      }
      visit_map(block, &mut |text| {
        if is_file_key(text) {
          push(text, block_id, "plugin:block");
        }
      });
    }
  }
  refs
    .into_iter()
    .map(|(blob_key, block_id, flavour)| BlobRef {
      blob_key,
      block_id,
      flavour,
    })
    .collect()
}

/// The padded URL-safe SHA-256 that clients use as the key of a file. Nothing
/// checks whether the file exists: it can arrive after the document.
fn is_file_key(text: &str) -> bool {
  text.len() == 44
    && text.strip_suffix('=').is_some_and(|digest| {
      digest
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    })
}

fn visit_map(map: ReadMap<'_>, found: &mut impl FnMut(&str)) {
  for (key, value) in map.iter() {
    found(key);
    visit(value, found);
  }
}

fn visit(value: ReadValue<'_>, found: &mut impl FnMut(&str)) {
  match value {
    ReadValue::Any(value) => visit_any(value, found),
    ReadValue::Map(map) => visit_map(map, found),
    ReadValue::Array(array) => array.iter().for_each(|value| visit(value, found)),
    _ => {}
  }
}

fn visit_any(value: ReadAny<'_>, found: &mut impl FnMut(&str)) {
  if let Some(text) = value.as_str() {
    found(text);
  } else if let Some(items) = value.array() {
    items.for_each(|item| visit_any(item, found));
  } else if let Some(entries) = value.object() {
    entries.for_each(|(key, item)| {
      found(key);
      visit_any(item, found);
    });
  }
}

#[cfg(test)]
mod tests {
  use y_octo::{Any, Doc};

  use super::*;

  #[test]
  fn every_entry_of_a_hold_keeps_the_file() {
    let doc = Doc::default();
    let mut blocks = doc.get_or_create_map("blocks").unwrap();
    blocks.insert("card".into(), Any::True).unwrap();
    let mut held = doc.get_or_create_map("ext:$blobs:card").unwrap();
    for name in [
      "org.example.cards:archived",
      "org.example.cards$8354803669605818:lasting",
      "org.example.cards$12.step:step",
      "org.example.cards$34.step:step",
      "org.example.cards$34.56:merged",
    ] {
      held.insert(name.into(), Any::True).unwrap();
    }
    let refs = document_blob_refs(doc.encode_update_v1().unwrap()).unwrap();
    let keys: Vec<_> = refs.iter().map(|reference| reference.blob_key.as_str()).collect();
    assert_eq!(keys, ["archived", "lasting", "merged", "step"]);
  }

  #[test]
  fn many_records_that_name_one_file_are_one_reference() {
    let key = format!("{:_<43}=", "drawing");
    let doc = Doc::default();
    let mut records = doc.get_or_create_map("ext:org.example.board:card").unwrap();
    for index in 0..=MAX_REFS {
      records.insert(index.to_string(), Any::String(key.clone())).unwrap();
    }
    let refs = document_blob_refs(doc.encode_update_v1().unwrap()).unwrap();
    assert_eq!(refs.len(), 1);
    assert_eq!(refs[0].blob_key, key);
  }
}
