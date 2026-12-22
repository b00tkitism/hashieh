import type { Doc } from 'yjs';

export function removeBlockData(doc: Doc | null, id: string): void;

export function replaceBlockData(doc: Doc, from: string, to: string): void;

export function restoreBlockData(doc: Doc, id: string, snapshot: object): void;

export function snapshotMiddleware(
  source?: Doc
): import('@blocksuite/store').TransformerMiddleware;
