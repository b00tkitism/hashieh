//! Files that plugins still need. AFFiNE's own parser only knows the files of
//! image and attachment blocks and the workspace avatar, so without this the
//! server deletes every other file after the grace period and never lists it for
//! download.
//!
//! The client writes the references: see `plugin-host/src/blob-refs.ts`. Change
//! the format and the rules in both places, and raise `PLUGIN_PARSER_VERSION` so
//! that old results cannot authorize a deletion.

use std::collections::BTreeSet;

use affine_doc_loader::BlobRef;
use y_octo::{ReadAny, ReadDoc, ReadMap, ReadText, ReadTextRun, ReadValue};

use super::{BlobRefProjectionError, MAX_SOURCE_BINARY_BYTES};

/// Raise this whenever the code below finds other references. The test
/// `other_references_need_a_new_number` holds what each number stands for.
pub(in crate::runtime) const PLUGIN_PARSER_VERSION: i32 = 2;

// Followed by the block ID. Keys are `<plugin id>$<entry>:<blob key>`. One
// plugin can have several entries for a file, and any of them keeps it.
const BLOCK_REFS: &str = "ext:$blobs:";
const WORKSPACE_REFS: &str = "plugin:$blobs";
const SETTINGS: &str = "plugin-settings";
const TEXTS: &str = "ext-text:";
const MAX_REFS: usize = 10_000;
const MAX_KEY_BYTES: usize = 1_024;
const MAX_PLACE_CHARS: usize = 256;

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
  let mut push = |key: &str, place: &str, flavour: &str| {
    // Postgres stores no NUL, so no file can have such a key. One reference that
    // it refuses would stop the cleanup of the workspace for good. The place is
    // only a note, and has to fit into the index.
    if !key.contains('\0') {
      let place = place.chars().filter(|&char| char != '\0').take(MAX_PLACE_CHARS);
      refs.insert((key.to_string(), place.collect::<String>(), flavour.to_string()));
    }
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
        file_keys(text).for_each(|key| push(key, name, "plugin:value"));
      });
    } else if name.starts_with(TEXTS)
      && let Some(text) = doc.text(name)
    {
      visit_text(text, &mut |text| {
        file_keys(text).for_each(|key| push(key, name, "plugin:value"));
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
        file_keys(text).for_each(|key| push(key, block_id, "plugin:block"));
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

/// The keys of files in a text: the padded URL-safe SHA-256 that clients use, and
/// the hexadecimal one that newer servers of AFFiNE accept as well. Nothing checks
/// whether the file exists: it can arrive after the document. A key too many only
/// keeps a file, but a user loses the file of a key that is missing.
fn file_keys(text: &str) -> impl Iterator<Item = &str> {
  let padded = text.match_indices('=').filter_map(|(end, _)| {
    let digest = text.get(end.checked_sub(43)?..end)?;
    digest
      .bytes()
      .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
      .then(|| &text[end - 43..=end])
  });
  let hexadecimal = text
    .split(|char: char| !char.is_ascii_hexdigit())
    .filter(|digits| digits.len() == 64);
  padded.chain(hexadecimal)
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
    ReadValue::Text(text) => visit_text(text, found),
    _ => {}
  }
}

fn visit_text(text: ReadText<'_>, found: &mut impl FnMut(&str)) {
  // Every edit and format cuts the text, also in the middle of a key.
  let mut whole = String::new();
  for run in text.runs() {
    match run {
      ReadTextRun::Text(part) => whole.push_str(part),
      ReadTextRun::Embed(value) | ReadTextRun::Format { value, .. } => visit_any(value, found),
    }
  }
  found(&whole);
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

  fn refs_of(doc: &Doc) -> Vec<BlobRef> {
    document_blob_refs(doc.encode_update_v1().unwrap()).unwrap()
  }

  /// One document with every way to name a file, and the names that do not count.
  fn sample() -> Doc {
    let doc = Doc::default();
    let key = |name: &str| format!("{name:_<43}=");
    let text = |value: String| Any::String(value);
    let put = |root: &str, name: &str, value: Any| {
      let mut map = doc.get_or_create_map(root).unwrap();
      map.insert(name.to_string(), value).unwrap();
    };

    put("ext:$blobs:card", "org.example:held", Any::True);
    put("ext:$blobs:card", "org.example:n\0ul", Any::True);
    put("ext:$blobs:deleted", "org.example:unheld", Any::True);
    put("plugin:$blobs", "org.example:workspace", Any::True);
    put("plugin:org.example", "list", Any::Array(vec![text(key("list"))]));
    put("plugin-settings", "url", text(format!("/blobs/{}?a=b", key("url"))));
    let records = "ext:org.example:card";
    put(records, &key("name"), Any::Null);
    put(records, "hex", text(format!("[\"{}\"]", "Ab01".repeat(16))));
    put(records, "short", text(key("short")[1..].to_string()));
    put(records, "long hex", text("0".repeat(65)));
    put(&format!("ext:n\0ul{}", "é".repeat(300)), "file", text(key("place")));

    // Typed in two steps, so that the text consists of several pieces.
    let mut shared = doc.get_or_create_text("ext-text:org.example:body:card").unwrap();
    let written = format!("é ![]({})", key("text"));
    shared.insert(0, &written[..20]).unwrap();
    shared.insert(0, "Before ").unwrap();
    shared.insert(26, &written[20..]).unwrap();
    let mut nested = doc.create_text().unwrap();
    let mut records = doc.get_or_create_map(records).unwrap();
    records.insert("nested".into(), nested.clone()).unwrap();
    nested.insert(0, key("nested")).unwrap();
    let mut other = doc.get_or_create_text("other").unwrap();
    other.insert(0, key("foreign")).unwrap();

    let mut blocks = doc.get_or_create_map("blocks").unwrap();
    for (id, flavour) in [("card", "org.example:card"), ("text", "affine:paragraph")] {
      let mut block = doc.create_map().unwrap();
      blocks.insert(id.into(), block.clone()).unwrap();
      block.insert("sys:flavour".into(), flavour).unwrap();
      block.insert("prop:file".into(), key(id)).unwrap();
    }
    doc
  }

  /// What each `PLUGIN_PARSER_VERSION` finds in `sample`. Servers trust results
  /// with their own number, and delete files on the word of them.
  const FOUND: &[(i32, &[&str])] = &[(
    2,
    &[
      "plugin:block card",
      "plugin:reference held",
      "plugin:reference workspace",
      "plugin:value Ab01Ab01Ab01Ab01Ab01Ab01Ab01Ab01Ab01Ab01Ab01Ab01Ab01Ab01Ab01Ab01",
      "plugin:value list",
      "plugin:value name",
      "plugin:value nested",
      "plugin:value place",
      "plugin:value text",
      "plugin:value url",
    ],
  )];

  #[test]
  fn other_references_need_a_new_number() {
    let mut found: Vec<_> = refs_of(&sample())
      .into_iter()
      .map(|found| format!("{} {}", found.flavour, found.blob_key.trim_end_matches(['_', '='])))
      .collect();
    found.sort();
    let found: Vec<_> = found.iter().map(String::as_str).collect();
    assert_eq!(
      FOUND.last(),
      Some(&(PLUGIN_PARSER_VERSION, found.as_slice())),
      "Raise PLUGIN_PARSER_VERSION and add a line to FOUND. Never change a line of a number that a server has used."
    );
    assert!(FOUND.is_sorted_by(|(a, _), (b, _)| a < b));
  }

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
    let refs = refs_of(&doc);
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
    let refs = refs_of(&doc);
    assert_eq!(refs.len(), 1);
    assert_eq!(refs[0].blob_key, key);
  }
}
