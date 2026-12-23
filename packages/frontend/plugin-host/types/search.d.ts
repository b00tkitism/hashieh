type Block = {
  get(field: 'blockId' | 'blob' | 'flavour'): string | string[] | undefined;
  insert(field: 'content', value: string): void;
};

export type ContentRequest = {
  workspace: string;
  docId: string;
  blockId: string;
  flavour: string;
  blobId?: string;
};

export type IndexProvider = {
  owner: { manifest: { id: string } };
  id: string;
  version: number | string;
  flavours?: readonly string[];
  fn: (
    request: ContentRequest & { signal: AbortSignal }
  ) => string | Promise<string>;
  report?: (problem: 'failed' | 'truncated', detail: unknown) => void;
};

/** Answers the indexer in the window where the plugins run. */
export function listen(
  workspace: () => string | undefined,
  providers: () => IndexProvider[],
  options?: {
    storage?: Pick<Storage, 'getItem' | 'setItem'>;
    starting?: (plugin: string) => boolean;
  }
): (() => void) & {
  announce(): void;
  invalidate(docIds?: string[]): void;
};

export function createPluginIndex(
  workspace: string,
  /**
   * Queue one note or all. Forget their stored clocks first if `stale`, and
   * return a promise for that.
   */
  schedule: (docId?: string, stale?: boolean) => unknown,
  indexVersion?: number
): {
  /** `version` belongs in the clock that is stored with these rows. */
  enrich(
    docId: string,
    blocks: Block[],
    timestamp: number
  ): Promise<{ complete: boolean; enriched: boolean; version?: number }>;
  isCurrent(docId: string, version?: number): boolean;
  /** The final version of rows whose last answers added no text. */
  settled(docId: string, timestamp: number): number | undefined;
  /** Declared block types that the crawler leaves out. */
  customFlavours(): Set<string>;
  forget(docId: string): void;
  close(): void;
} | undefined;
