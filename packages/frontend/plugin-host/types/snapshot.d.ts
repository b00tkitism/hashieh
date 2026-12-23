import type { Doc } from 'yjs';

export function removeBlockData(doc: Doc | null, id: string): void;

export function replaceBlockData(doc: Doc, from: string, to: string): void;

export function restoreBlockData(doc: Doc, id: string, snapshot: object): void;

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
