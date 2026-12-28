import type { Doc } from 'yjs';

export function pluginBlobKeys(
  doc: Doc,
  known: ReadonlySet<string>
): Set<string>;
