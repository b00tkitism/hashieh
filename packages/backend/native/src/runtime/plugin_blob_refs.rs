//! Files that plugins still need. AFFiNE's own parser only knows the files of
//! image and attachment blocks and the workspace avatar, so without this the
//! server deletes every other file after the grace period and never lists it for
//! download.
//!
//! The client writes the references: see `plugin-host/src/blob-refs.ts`. Change
//! the format and the rules in both places, and raise `PLUGIN_PARSER_VERSION` so
//! that old results cannot authorize a deletion. The cases in
//! `plugin-host/test/blob-cases.json` hold for both.

use std::{
  collections::{BTreeSet, HashSet},
  sync::{Arc, Mutex},
};

use affine_doc_loader::BlobRef;
use sqlx::{PgConnection, PgPool};
use y_octo::{ReadAny, ReadArray, ReadDoc, ReadMap, ReadText, ReadTextRun, ReadValue, YTypeKind};

use super::{
  BlobRefProjectionError, RuntimeError, RuntimeResult,
  storage_runtime::doc_blob_refs::{MAX_SOURCE_BINARY_BYTES, blob_source_limits},
};

/// Raise this whenever the code below finds other files. The test
/// `other_files_need_a_new_number` holds what each number stands for.
pub(in crate::runtime) const PLUGIN_PARSER_VERSION: i32 = 3;

// Followed by the block ID. Keys are `<plugin id>$<entry>:<blob key>`. One
// plugin can have several entries for a file, and any of them keeps it.
const BLOCK_REFS: &str = "ext:$blobs:";
const WORKSPACE_REFS: &str = "plugin:$blobs";
const PLUGIN_ROOTS: [&str; 3] = ["ext:", "ext-text:", "plugin:"];
const SETTINGS: &str = "plugin-settings";
// Everybody who can write a document decides what stands in it. Beyond these
// limits the server gives up on the document, and then deletes nothing.
const MAX_FILES: usize = 10_000;
const MAX_DEPTH: usize = 100;
const MAX_KEY_BYTES: usize = 1_024;
// Keys as AFFiNE makes them today, see `is_digest` and `Files::string`.
const DIGEST_SQL: &str = "'^([A-Za-z0-9_-]{43}=?|[0-9A-Fa-f]{64})$'";

/// The keys of the workspace from before AFFiNE required a SHA-256. A workspace
/// can have very many files, so this only asks for the names that a document has.
#[derive(Clone, Default)]
pub(in crate::runtime) struct OwnKeys {
  known: Arc<HashSet<String>>,
  open: Arc<Mutex<HashSet<String>>>,
}

impl OwnKeys {
  /// Asks for the names that were read since the last call. If there are such
  /// keys among them, the same has to be read again.
  pub(in crate::runtime) async fn read_again(
    &mut self,
    connection: &mut PgConnection,
    workspace_id: &str,
  ) -> RuntimeResult<bool> {
    let names = std::mem::take(&mut *self.open.lock().expect("no reader panics with the names"));
    if names.is_empty() {
      return Ok(false);
    }
    // More names than anybody should ask for. Then the document has not kept them all.
    let all = names.len() > MAX_FILES;
    let query = if all {
      format!("SELECT key FROM blobs WHERE workspace_id=$1 AND (length(key) NOT IN (43,44,64) OR key !~ {DIGEST_SQL})")
    } else {
      "SELECT key FROM blobs WHERE workspace_id=$1 AND key=ANY($2)".to_string()
    };
    let mut query = sqlx::query_scalar::<_, String>(&query).bind(workspace_id);
    if !all {
      query = query.bind(names.into_iter().collect::<Vec<_>>());
    }
    let found = query
      .fetch_all(connection)
      .await
      .map_err(|error| RuntimeError::database("load keys that are no digest", error))?;
    let before = self.known.len();
    Arc::make_mut(&mut self.known).extend(found);
    Ok(self.known.len() > before)
  }
}

/// The server is about to list a file that it found in the storage. Documents
/// that were parsed without a key of `own_keys` have to be parsed again.
pub(in crate::runtime) async fn before_listing(pool: &PgPool, workspace_id: &str, key: &str) -> RuntimeResult<()> {
  let query = format!(
    "DELETE FROM doc_blob_ref_projections WHERE workspace_id=$1 AND $2 !~ {DIGEST_SQL} AND NOT EXISTS(SELECT 1 FROM \
     blobs WHERE workspace_id=$1 AND key=$2)"
  );
  sqlx::query(&query)
    .bind(workspace_id)
    .bind(key)
    .execute(pool)
    .await
    .map_err(|error| RuntimeError::database("forget blob refs without a key", error))?;
  Ok(())
}

/// The files plugins need, for readers of the document. A failure here must not
/// take away the images of the document, so it only leaves out plugin files.
pub(in crate::runtime) fn readable_blob_keys(blob: &[u8], workspace_root: bool) -> Vec<Box<str>> {
  let mut files = PluginFiles::default();
  let _ = files.read(blob, workspace_root);
  files.keys.into_iter().map(String::into_boxed_str).collect()
}

fn mentions_plugins(blob: &[u8]) -> bool {
  blob.windows(7).any(|bytes| bytes == b"plugin:" || bytes == b"plugin-")
}

fn read_workspace(blob: &[u8]) -> Result<ReadDoc, BlobRefProjectionError> {
  let limits = blob_source_limits(true);
  if blob.len() > limits.max_input_bytes {
    return Err(BlobRefProjectionError::SourceTooLarge);
  }
  ReadDoc::from_update_v1_with_limits(blob, limits).map_err(|error| match error {
    y_octo::ReadError::ResourceLimit(_) => BlobRefProjectionError::Unsupported,
    _ => BlobRefProjectionError::InvalidBinary,
  })
}

type Visit = Result<(), BlobRefProjectionError>;

/// Collects the files plugins need until the first limit. A key too many only
/// keeps a file, but a user loses the file of a key that is missing. Nothing
/// checks whether the file exists: it can arrive after the document.
#[derive(Default)]
pub(in crate::runtime) struct PluginFiles {
  own: OwnKeys,
  /// Other names that could be such keys, until there are too many.
  names: HashSet<String>,
  keys: BTreeSet<String>,
  depth: usize,
  hidden: bool,
}

fn is_digest(text: &str) -> bool {
  let is_letter = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_';
  text.len() == 43 && text.bytes().all(is_letter)
}

// Postgres stores no NUL and no longer key, so no file can have such a key.
// One reference that it refuses would stop the cleanup of the workspace.
fn can_be_key(text: &str) -> bool {
  !text.is_empty() && text.len() <= MAX_KEY_BYTES && !text.contains('\0')
}

impl PluginFiles {
  pub(in crate::runtime) fn new(own: OwnKeys) -> Self {
    Self { own, ..Self::default() }
  }

  /// Adds the files of one version of a document. Fails if it cannot be read
  /// completely, so that a gap never looks like a missing reference.
  pub(in crate::runtime) fn read(&mut self, blob: &[u8], workspace_root: bool) -> Visit {
    let doc = if !workspace_root {
      if blob.len() as i64 > MAX_SOURCE_BINARY_BYTES {
        return Err(BlobRefProjectionError::SourceTooLarge);
      }
      ReadDoc::from_full_update_v1_with_limits(blob, blob_source_limits(false)).map_err(|error| match error {
        y_octo::ReadError::ResourceLimit(_) => BlobRefProjectionError::Unsupported,
        y_octo::ReadError::IncompleteSnapshot(_) => BlobRefProjectionError::PendingDependency,
        y_octo::ReadError::InvalidUpdate(_) => BlobRefProjectionError::InvalidBinary,
      })?
    } else if mentions_plugins(blob) {
      read_workspace(blob)?
    } else {
      // Update V1 stores root names as plain UTF-8. Most workspaces stop here.
      return Ok(());
    };
    self.read_document(&doc)
  }

  pub(in crate::runtime) fn read_document(&mut self, doc: &ReadDoc) -> Visit {
    self.document(doc)?;
    let mut open = self.own.open.lock().expect("no reader panics with the names");
    open.extend(self.names.drain());
    drop(open);
    // Old workspaces can have a permanently incomplete root document, which only
    // matters if the missing part could belong to a plugin.
    if doc.is_incomplete() {
      return Err(BlobRefProjectionError::PendingDependency);
    }
    if self.hidden {
      return Err(BlobRefProjectionError::Unsupported);
    }
    Ok(())
  }

  /// One reference for each file, however many places name it. Nothing reads the
  /// place, and the names of places would take memory without a limit.
  pub(in crate::runtime) fn into_refs(self) -> impl Iterator<Item = BlobRef> {
    self.keys.into_iter().map(|blob_key| BlobRef {
      blob_key,
      block_id: "plugin".to_string(),
      flavour: "plugin:file".to_string(),
    })
  }

  fn add(&mut self, key: &str) -> Visit {
    if !can_be_key(key) || self.keys.contains(key) {
      return Ok(());
    }
    if self.keys.len() == MAX_FILES {
      return Err(BlobRefProjectionError::RefCountTooLarge);
    }
    self.keys.insert(key.to_string());
    Ok(())
  }

  fn document(&mut self, doc: &ReadDoc) -> Visit {
    let blocks = doc.map("blocks");
    for name in doc.root_names() {
      let block_id = name.strip_prefix(BLOCK_REFS);
      if name == WORKSPACE_REFS || block_id.is_some() {
        // The references of a deleted block can remain, so that Redo finds them.
        let exists = block_id.is_none_or(|id| blocks.is_some_and(|blocks| blocks.contains_key(id)));
        for entry in doc.map(name).filter(|_| exists).iter().flat_map(|root| root.keys()) {
          if let Some((_, key)) = entry.split_once(':') {
            self.add(key)?;
          }
        }
      } else if name == SETTINGS || PLUGIN_ROOTS.iter().any(|prefix| name.starts_with(prefix)) {
        // Plugins that do not hold their files must not lose them. Update V1 does
        // not say of which type a root is.
        if let (Some(map), Some(text), Some(array)) = (doc.map(name), doc.text(name), doc.array(name)) {
          self.map(map)?;
          let hidden = self.hidden;
          self.text(text)?;
          self.hidden = hidden;
          self.types(array)?;
        }
      }
    }
    for block in blocks
      .iter()
      .flat_map(|blocks| blocks.values())
      .filter_map(ReadValue::as_map)
    {
      let flavour = block.get("sys:flavour").and_then(|value| value.as_any()?.as_str());
      // Plugins can write files into the cells of a database, which AFFiNE ignores.
      if flavour.is_some_and(|flavour| !flavour.starts_with("affine:") || flavour == "affine:database") {
        self.map(block)?;
      }
    }
    Ok(())
  }

  fn map(&mut self, map: ReadMap<'_>) -> Visit {
    for (key, value) in map.iter() {
      self.string(key)?;
      self.value(value)?;
    }
    Ok(())
  }

  fn value(&mut self, value: ReadValue<'_>) -> Visit {
    // A recursion without an end would take the whole server down.
    if self.depth == MAX_DEPTH {
      return Err(BlobRefProjectionError::Unsupported);
    }
    self.depth += 1;
    match value {
      ReadValue::Any(value) => self.any(value)?,
      ReadValue::Map(map) => self.map(map)?,
      ReadValue::Array(array) => {
        for value in array.iter() {
          self.value(value)?;
        }
      }
      ReadValue::Text(text) => self.text(text)?,
      ReadValue::Xml { kind, map, array, .. } => {
        // The reader does not show the formats of an XML text.
        self.hidden |= kind == YTypeKind::XMLText;
        self.map(map)?;
        self.types(array)?;
      }
      ReadValue::Doc { .. } => {}
    }
    self.depth -= 1;
    Ok(())
  }

  /// Shared types that stand in a text or in an XML element.
  fn types(&mut self, array: ReadArray<'_>) -> Visit {
    for value in array.iter().filter(|value| value.as_any().is_none()) {
      self.value(value)?;
    }
    Ok(())
  }

  fn text(&mut self, text: ReadText<'_>) -> Visit {
    // Every edit cuts the text, also in the middle of a key, and so does every
    // format and embed. But these also stand between a key and its neighbours.
    let (mut whole, mut start, mut length) = (String::new(), 0, 0);
    for run in text.runs() {
      let value = match run {
        ReadTextRun::Text(part) => {
          whole.push_str(part);
          length += part.encode_utf16().count() as u64;
          continue;
        }
        ReadTextRun::Embed(value) => {
          length += value.array().map_or(1, |items| items.count() as u64);
          value
        }
        ReadTextRun::Format { key, value } => {
          self.string(key)?;
          value
        }
      };
      self.string(&whole[start..])?;
      start = whole.len();
      self.any(value)?;
    }
    if start > 0 {
      self.string(&whole[start..])?;
    }
    // A shared type in the text counts, but the reader does not show it.
    self.hidden |= length < text.len();
    self.string(&whole)
  }

  fn any(&mut self, value: ReadAny<'_>) -> Visit {
    // The reader of the document limits the depth of these.
    if let Some(text) = value.as_str() {
      self.string(text)?;
    } else if let Some(bytes) = value.as_binary() {
      self.string(&String::from_utf8_lossy(bytes))?;
    } else if let Some(items) = value.array() {
      for item in items {
        self.any(item)?;
      }
    } else if let Some(entries) = value.object() {
      for (key, item) in entries {
        self.string(key)?;
        self.any(item)?;
      }
    }
    Ok(())
  }

  /// The keys of files in a string. Clients use the padded URL-safe SHA-256,
  /// which a URL can encode, and newer servers of AFFiNE accept the hexadecimal
  /// one as well. Any other key only counts if it is the whole string.
  fn string(&mut self, text: &str) -> Visit {
    if is_digest(text) || self.own.known.contains(text) {
      self.add(text)?;
    } else if self.names.len() <= MAX_FILES
      && can_be_key(text)
      && !text.strip_suffix('=').is_some_and(is_digest)
      && !self.names.contains(text)
    {
      self.names.insert(text.to_string());
    }
    for (end, _) in text.match_indices(['=', '%']) {
      // A URL in a URL is encoded twice.
      let code = text[end..].strip_prefix('%').map(|code| code.trim_start_matches("25"));
      if code.is_none_or(|code| code.starts_with("3D") || code.starts_with("3d"))
        && let Some(digest) = end.checked_sub(43).and_then(|start| text.get(start..end))
        && is_digest(digest)
      {
        self.add(&format!("{digest}="))?;
      }
    }
    // Letters before or after it can look like digits, as in `%2F` or `\b`.
    for digits in text.split(|char: char| !char.is_ascii_hexdigit()) {
      if digits.len() >= 64 {
        self.add(&digits[..64])?;
        self.add(&digits[digits.len() - 64..])?;
      }
    }
    Ok(())
  }
}

#[cfg(test)]
mod tests {
  use base64::{Engine, prelude::BASE64_STANDARD};
  use y_octo::{Any, Doc};

  use super::*;

  #[derive(serde::Deserialize)]
  struct Case {
    name: String,
    key: String,
    kept: bool,
    own: bool,
    update: String,
  }

  fn files_of(update: Vec<u8>, own: &[&str]) -> Result<Vec<String>, BlobRefProjectionError> {
    let known = Arc::new(own.iter().map(ToString::to_string).collect());
    let mut files = PluginFiles::new(OwnKeys {
      known,
      ..Default::default()
    });
    files.read(&update, false)?;
    Ok(files.into_refs().map(|found| found.blob_key).collect())
  }

  /// The names of the shared cases in which the server keeps the file.
  fn kept_cases() -> Vec<String> {
    let cases = include_str!("../../../../frontend/plugin-host/test/blob-cases.json");
    let cases: Vec<Case> = serde_json::from_str(cases).unwrap();
    let keeps = |case: &Case| {
      let own = if case.own { vec![case.key.as_str()] } else { Vec::new() };
      // Nothing is deleted while the server cannot read a document.
      let kept =
        files_of(BASE64_STANDARD.decode(&case.update).unwrap(), &own).map_or(true, |keys| keys.contains(&case.key));
      assert_eq!(kept, case.kept, "{}", case.name);
      kept
    };
    cases.into_iter().filter(keeps).map(|case| case.name).collect()
  }

  /// The cases in which each `PLUGIN_PARSER_VERSION` keeps the file, besides those of the earlier
  /// ones. Servers trust results with their own number, and delete files on the word of them.
  const KEPT: &[(i32, &[&str])] = &[
    (
      2,
      &[
        "held by a block",
        "held before entries",
        "held by an Undo step",
        "held without a plugin",
        "own key held",
        "own key with colons held",
        "held by the workspace",
        "value",
        "own key as a value",
        "value without padding",
        "hexadecimal value",
        "key in a URL",
        "key after a key",
        "encoded key",
        "encoded key in small letters",
        "key encoded twice",
        "key in JSON",
        "hexadecimal key in a URL",
        "encoded hexadecimal key",
        "hexadecimal key in JSON",
        "hexadecimal key before a digit",
        "name of a record",
        "own key as a name",
        "list",
        "object",
        "name in an object",
        "bytes",
        "map",
        "array",
        "text in a record",
        "map in a text in a record",
        "XML text",
        "link in an XML text",
        "attribute of an XML element",
        "child of an XML element",
        "array as a root",
        "map in an array as a root",
        "text as a root",
        "plugin data",
        "settings",
        "text typed in pieces",
        "own key as a text",
        "own key before a picture",
        "own key after a picture",
        "key cut by a format",
        "key cut by a picture",
        "bold hexadecimal key between digits",
        "hexadecimal key after a picture",
        "link",
        "format",
        "link that two people change",
        "picture",
        "map in a text",
        "text of a deleted block",
        "property of a block",
      ],
    ),
    (3, &["picture in a database"]),
  ];

  #[test]
  fn other_files_need_a_new_number() {
    let kept = kept_cases();
    let kept: Vec<_> = kept.iter().map(String::as_str).collect();
    let known: Vec<_> = KEPT.iter().flat_map(|(_, names)| names.to_vec()).collect();
    assert_eq!(
      (KEPT.last().unwrap().0, known),
      (PLUGIN_PARSER_VERSION, kept),
      "Raise PLUGIN_PARSER_VERSION and add a line to KEPT. Never take a name from the line of a number that a server \
       has used, and only add one that its code found as well."
    );
    assert!(KEPT.is_sorted_by(|(a, _), (b, _)| a < b));
  }

  fn doc_with_records(count: usize, record: impl Fn(usize) -> (String, String)) -> Vec<u8> {
    let doc = Doc::default();
    let mut records = doc
      .get_or_create_map(format!("ext:org.example.board:{}", "é".repeat(300)))
      .unwrap();
    for index in 0..count {
      let (name, value) = record(index);
      records.insert(name, Any::String(value)).unwrap();
    }
    doc.encode_update_v1().unwrap()
  }

  #[test]
  fn a_file_counts_once_and_too_many_files_are_refused() {
    let key = |index: usize| format!("{index:_<43}=");
    let one = doc_with_records(MAX_FILES + 1, |index| (index.to_string(), key(0)));
    assert_eq!(files_of(one, &[]).unwrap(), [key(0)]);

    let most = doc_with_records(MAX_FILES, |index| (index.to_string(), key(index)));
    assert_eq!(files_of(most, &[]).unwrap().len(), MAX_FILES);
    let too_many = doc_with_records(MAX_FILES + 1, |index| (index.to_string(), key(index)));
    assert!(matches!(
      files_of(too_many.clone(), &[]),
      Err(BlobRefProjectionError::RefCountTooLarge)
    ));
    // The page history counts together with the document.
    let mut files = PluginFiles::default();
    let half = |from| doc_with_records(MAX_FILES / 2 + 1, move |index| (index.to_string(), key(from + index)));
    assert!(files.read(&half(0), false).is_ok() && files.read(&half(0), false).is_ok());
    assert!(files.read(&half(MAX_FILES), false).is_err());
    // A reader still gets the first ones.
    assert_eq!(readable_blob_keys(&too_many, false).len(), MAX_FILES);
  }

  #[test]
  fn keys_that_the_database_refuses_are_left_out() {
    let doc = Doc::default();
    let mut held = doc.get_or_create_map(WORKSPACE_REFS).unwrap();
    let longest = "k".repeat(MAX_KEY_BYTES);
    for key in [&longest, &format!("{longest}k"), "n\0ul", ""] {
      held.insert(format!("org.example.cards$1:{key}"), Any::True).unwrap();
    }
    assert_eq!(files_of(doc.encode_update_v1().unwrap(), &[]).unwrap(), [longest]);
  }

  #[test]
  fn a_very_deep_document_does_not_end_the_server() {
    let doc = Doc::default();
    let mut map = doc.get_or_create_map("ext:org.example.board:card").unwrap();
    for _ in 0..1_000 {
      let next = doc.create_map().unwrap();
      map.insert("next".into(), next.clone()).unwrap();
      map = next;
    }
    let update = doc.encode_update_v1().unwrap();
    assert!(files_of(update.clone(), &[]).is_err());
    assert!(readable_blob_keys(&update, false).is_empty());
  }
}
