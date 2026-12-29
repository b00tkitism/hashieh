import type { Doc, Map } from 'yjs';

export function recordMaps(
  doc: Doc,
  namespace: string,
  block: string
): Map<unknown>[];

export function removeBlockData(doc: Doc | null, id: string): void;

export function replaceBlockData(
  doc: Doc,
  from: string,
  to: string,
  joined?: boolean
): void;

export function restoreBlockData(doc: Doc, id: string, snapshot: object): void;

export function pasteBlockData(
  doc: Doc,
  id: string,
  snapshot: object,
  fromDoc?: string
): void;

export function snapshotMiddleware(
  source?: Doc
): import('@blocksuite/store').TransformerMiddleware;

export function saveWorkspaceData(
  root: Doc
): { data: unknown; blobs: string[] } | undefined;

export function restoreWorkspaceData(
  root: Doc,
  data: unknown,
  ids: ReadonlyMap<string, string>
): { id: string; type?: string }[];
