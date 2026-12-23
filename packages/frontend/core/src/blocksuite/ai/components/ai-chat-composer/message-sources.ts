import { withDraftAbort } from '@affine/core/modules/ai-button/services/ai-draft-async';
import { I18n } from '@affine/i18n';

import {
  SelectedSourcesFailedError,
  SelectedSourcesUnavailableError,
} from '../../provider/error';
import type {
  AIChatRetrySource,
  AIChatScopeSelector,
  AIChatSourceCheck,
  AIChatSourcePlan,
} from '../../runtime/chat';
import type { DocDisplayConfig, LibrarySource } from '../ai-chat-chips/type';

/** Every check is a request for members, and some messages have many sources. */
const PARALLEL_CHECKS = 6;
/** After this a check makes room for the next one. Its answer still counts. */
const SLOW_CHECK = 5_000;
/** Restarts with every answer, so a slow connection can finish a long list. */
const ANSWER_TIMEOUT = 15_000;
const NAMED_SOURCES = 3;

/** Follows one round of checks, also after nobody waits for it anymore. */
export type SourceObserver = {
  answer(source: LibrarySource, available: boolean): void;
  end(): void;
};

export class SourcesUnavailableError extends SelectedSourcesUnavailableError {
  constructor(readonly sources: readonly LibrarySource[]) {
    super('Selected sources are unavailable');
  }
}

export class SourcesUncheckedError extends SelectedSourcesFailedError {
  constructor(readonly sources: readonly LibrarySource[]) {
    super('Selected sources could not be checked');
  }
}

export const sourceKey = ({ kind, id }: { kind: string; id: string }) =>
  `${kind}:${id}`;

export function toLibrarySource(
  item: AIChatScopeSelector
): LibrarySource | undefined {
  switch (item.kind) {
    case 'doc':
      return { kind: 'doc', id: item.docId };
    case 'tag':
      return { kind: 'tag', id: item.tagId };
    case 'collection':
      return { kind: 'collection', id: item.collectionId };
    default:
      return undefined;
  }
}

/** Settles with the work, or after the delay if that comes first. */
function settledWithin(work: Promise<void>, delay: number) {
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, delay);
  return Promise.race([work, promise]).finally(() => clearTimeout(timer));
}

/**
 * Asks whether each source can be used. A check that fails or is slow never
 * keeps another source from being checked. This stops waiting when no answer
 * arrives for a while; later answers still reach the observer until the signal
 * is aborted.
 */
export async function checkSources(
  sources: readonly LibrarySource[],
  options: {
    config: () => DocDisplayConfig;
    signal: AbortSignal;
    cached?: boolean;
    observer?: SourceObserver;
  }
): Promise<{ unavailable: LibrarySource[]; unchecked: LibrarySource[] }> {
  const { config, signal, cached, observer } = options;
  const queue = [...sources];
  const answers = new Map<LibrarySource, boolean>();
  const silence = Promise.withResolvers<void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let isWaiting = true;
  const waitForAnswer = () => {
    clearTimeout(timer);
    if (isWaiting) timer = setTimeout(silence.resolve, ANSWER_TIMEOUT);
  };
  const ask = async (source: LibrarySource) => {
    const available = await withDraftAbort(
      (async () =>
        config().isSourceAvailable(
          source,
          signal,
          ...(cached ? [{ cached }] : [])
        ))(),
      signal
    );
    answers.set(source, available);
    waitForAnswer();
    observer?.answer(source, available);
  };
  const asked: Promise<void>[] = [];
  const work = async () => {
    while (!signal.aborted) {
      const source = queue.shift();
      if (!source) return;
      // Whatever has no answer in the end is reported as unchecked.
      const answer = ask(source).catch(() => {});
      asked.push(answer);
      await settledWithin(answer, SLOW_CHECK);
    }
  };
  const finish = async () => {
    await Promise.all(Array.from({ length: PARALLEL_CHECKS }, work));
    await Promise.all(asked);
    observer?.end();
  };
  waitForAnswer();
  try {
    await Promise.race([finish(), silence.promise]);
  } finally {
    isWaiting = false;
    clearTimeout(timer);
  }
  signal.throwIfAborted();
  return {
    unavailable: sources.filter(source => answers.get(source) === false),
    unchecked: sources.filter(source => !answers.has(source)),
  };
}

/** The current name if the source is known here, else the one it was saved as. */
export function sourceName(
  config: DocDisplayConfig,
  source: LibrarySource,
  savedName?: string
) {
  const found = config.findSource(source);
  return (typeof found === 'object' && found.name) || savedName || source.id;
}

export function listSourceNames(names: readonly string[]) {
  const shown = names.slice(0, NAMED_SOURCES).join(', ');
  const more = names.length - NAMED_SOURCES;
  return more > 0
    ? I18n['com.affine.ai.chat-panel.sources-more']({
        names: shown,
        count: String(more),
      })
    : shown;
}

/** Keeps one identity for a file across saves, reloads and remounts. */
const fileIds = new WeakMap<File, string>();

export function setFileId(file: File, id: string) {
  fileIds.set(file, id);
}

export function getFileId(file: File) {
  let id = fileIds.get(file);
  if (!id) {
    id = crypto.randomUUID();
    fileIds.set(file, id);
  }
  return id;
}

/** The same source has the same key in the composer and in every message. */
export function itemKey(item: AIChatScopeSelector) {
  const source = toLibrarySource(item);
  if (source) return sourceKey(source);
  switch (item.kind) {
    case 'file':
      return sourceKey({ kind: 'file', id: getFileId(item.file) });
    case 'blob':
      return attachmentKey(item.blobId);
    case 'favorite':
      return sourceKey({ kind: 'favorite', id: item.favoriteId });
    default:
      throw new Error('Unknown AI chat source');
  }
}

export const attachmentKey = (id: string) =>
  sourceKey({ kind: 'attachment', id });

/**
 * The sources of one message, fixed when the user sends it. Only the user takes
 * something out, by removing exactly that source; whatever else happens to the
 * composer belongs to the next message. Documents, tags and collections are
 * checked before the first attempt and before each retry, which can happen after
 * the view that sent the message was replaced. Files need no check.
 */
export class MessageSources implements AIChatSourceCheck {
  private checked: readonly LibrarySource[] = [];
  private readonly removed = new Set<string>();
  /** What the composer holds or held of this message. */
  private readonly selected: Set<AIChatScopeSelector>;
  private listed?: readonly AIChatRetrySource[];

  constructor(
    private readonly options: {
      config: () => DocDisplayConfig;
      items: readonly AIChatScopeSelector[];
      docIds: readonly string[];
      attachments: readonly { sourceId: string; name: string }[];
      /** Whether these context sources are still the ones of this message. */
      holdsContext?: (field: 'docs' | 'attachments') => boolean;
      observe?: (
        sources: readonly LibrarySource[]
      ) => SourceObserver | undefined;
    }
  ) {
    this.selected = new Set(options.items);
  }

  get isEmpty() {
    const { items, docIds, attachments } = this.options;
    return !items.length && !docIds.length && !attachments.length;
  }

  /** Files alone are ready at once. */
  get needsAnswer() {
    return this.librarySources.length > 0;
  }

  /** False once the user removed something. */
  get isComplete() {
    return !this.removed.size;
  }

  list() {
    this.listed ??= this.describe();
    return this.listed;
  }

  get selection() {
    return JSON.stringify(this.list().map(({ key }) => key));
  }

  /** The kind of context source with this key that the message was sent with. */
  private contextField(key: string) {
    const { docIds, attachments } = this.options;
    if (docIds.some(id => sourceKey({ kind: 'doc', id }) === key))
      return 'docs';
    if (attachments.some(({ sourceId }) => attachmentKey(sourceId) === key))
      return 'attachments';
    return undefined;
  }

  isHeld(
    key: string,
    items: readonly AIChatScopeSelector[],
    contextKeys: ReadonlySet<string>
  ) {
    if (items.some(item => this.selected.has(item) && itemKey(item) === key))
      return true;
    const field = this.contextField(key);
    return (
      !!field && contextKeys.has(key) && !!this.options.holdsContext?.(field)
    );
  }

  setIncluded(key: string, isIncluded: boolean, item?: AIChatScopeSelector) {
    if (
      this.removed.has(key) !== isIncluded ||
      !(
        this.options.items.some(item => itemKey(item) === key) ||
        this.contextField(key)
      )
    )
      return false;
    if (isIncluded) {
      this.removed.delete(key);
      if (item) this.selected.add(item);
    } else this.removed.add(key);
    this.listed = undefined;
    return true;
  }

  isSent(item: AIChatScopeSelector, { keys }: AIChatSourcePlan) {
    return this.selected.has(item) && keys.has(itemKey(item));
  }

  private readonly isIncluded = (key: string) => !this.removed.has(key);

  private get remaining() {
    const { items, docIds, attachments } = this.options;
    const { isIncluded } = this;
    return {
      items: items.filter(item => isIncluded(itemKey(item))),
      docIds: docIds.filter(id => isIncluded(sourceKey({ kind: 'doc', id }))),
      attachments: attachments.filter(({ sourceId }) =>
        isIncluded(attachmentKey(sourceId))
      ),
    };
  }

  private get librarySources() {
    const { items, docIds } = this.remaining;
    const sources = new Map<string, LibrarySource>();
    for (const source of [
      ...items.map(toLibrarySource),
      ...docIds.map(id => ({ kind: 'doc' as const, id })),
    ])
      if (source) sources.set(sourceKey(source), source);
    return [...sources.values()];
  }

  private describe(): AIChatRetrySource[] {
    const { items, docIds, attachments } = this.remaining;
    const config = this.options.config();
    const sources = new Map<string, AIChatRetrySource>();
    const add = (source: AIChatRetrySource) => {
      if (!sources.has(source.key)) sources.set(source.key, source);
    };
    for (const item of items) {
      const key = itemKey(item);
      const source = toLibrarySource(item);
      const savedName = 'name' in item ? item.name : undefined;
      if (source)
        add({
          key,
          kind: source.kind,
          name: sourceName(config, source, savedName),
        });
      else if (item.kind === 'file')
        add({ key, kind: 'file', name: item.file.name });
      else if (item.kind === 'blob')
        add({ key, kind: 'file', name: item.blobId });
      else add({ key, kind: 'favorite', name: savedName ?? '' });
    }
    for (const id of docIds) {
      const source = { kind: 'doc', id } as const;
      add({
        key: sourceKey(source),
        kind: 'doc',
        name: sourceName(config, source),
      });
    }
    for (const { sourceId, name } of attachments)
      add({ key: attachmentKey(sourceId), kind: 'file', name });
    return [...sources.values()];
  }

  async resolve(signal: AbortSignal): Promise<AIChatSourcePlan> {
    const { config, observe } = this.options;
    const checked = new Map<string, LibrarySource>();
    const unavailable: LibrarySource[] = [];
    const unchecked: LibrarySource[] = [];
    // The user can add a source again while the others are checked.
    for (;;) {
      const added = this.librarySources.filter(
        source => !checked.has(sourceKey(source))
      );
      if (!added.length) break;
      const result = await checkSources(added, {
        config,
        signal,
        observer: observe?.(added),
      });
      for (const source of added) checked.set(sourceKey(source), source);
      unavailable.push(...result.unavailable);
      unchecked.push(...result.unchecked);
    }
    // Removing a source while it is checked withdraws it from the message.
    const remains = (source: LibrarySource) =>
      this.isIncluded(sourceKey(source));
    const gone = unavailable.filter(remains);
    if (gone.length) throw new SourcesUnavailableError(gone);
    const unknown = unchecked.filter(remains);
    if (unknown.length) throw new SourcesUncheckedError(unknown);
    this.checked = [...checked.values()].filter(remains);
    this.assertPresent();
    this.listed = undefined;
    const { items, docIds, attachments } = this.remaining;
    return {
      items: new Map(
        items.map(item => {
          const source = toLibrarySource(item);
          if (!source) return [item, {}];
          return [
            item,
            {
              name: sourceName(
                config(),
                source,
                'name' in item ? item.name : undefined
              ),
              docIds:
                source.kind === 'tag'
                  ? config().getTagPageIds(source.id)
                  : source.kind === 'collection'
                    ? config().getCollectionPageIds(source.id)
                    : undefined,
            },
          ];
        })
      ),
      docIds,
      blobIds: attachments.map(({ sourceId }) => sourceId),
      selection: this.selection,
      keys: new Set(this.list().map(({ key }) => key)),
    };
  }

  /** Something checked first can be gone when the last answer arrives. */
  assertPresent() {
    const { findSource } = this.options.config();
    const missing = this.checked.filter(
      source => findSource(source) === 'missing'
    );
    if (missing.length) throw new SourcesUnavailableError(missing);
  }
}
