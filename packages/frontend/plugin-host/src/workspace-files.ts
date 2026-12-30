import type { BlobInfo } from './blob-refs';

type Files = {
  /** Bytes read or stored by the plugin during this workspace session. */
  verified: Map<string, BlobInfo>;
  /** Metadata kept when moving a blob reference between records. */
  released: Map<string, BlobInfo>;
};

// Reopening the exact same workspace instance starts a new session.
export type WorkspaceFiles = WeakMap<AbortSignal, Files>;

export function workspaceFiles(files: WorkspaceFiles, session: AbortSignal) {
  let known = files.get(session);
  if (!known) {
    known = { verified: new Map(), released: new Map() };
    files.set(session, known);
  }
  return known;
}
