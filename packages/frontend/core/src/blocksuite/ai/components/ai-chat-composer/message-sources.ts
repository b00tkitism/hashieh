import { withDraftAbort } from '@affine/core/modules/ai-button/services/ai-draft-async';
import { I18n } from '@affine/i18n';

import {
  SelectedSourcesFailedError,
  SelectedSourcesUnavailableError,
} from '../../provider/error';
import type {
  AIChatRuntime,
  AIChatScopeSelector,
  AIChatSourceCheck,
  AIChatSourcePlan,
} from '../../runtime/chat';
import type { DocDisplayConfig, LibrarySource } from '../ai-chat-chips/type';

/** Every check is a request for members, and some messages have many sources. */
const PARALLEL_CHECKS = 6;
/** Restarts with every answer, so a slow connection can finish a long list. */
const ANSWER_TIMEOUT = 15_000;
const NAMED_SOURCES = 3;

/** Follows one round of checks. */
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

/**
 * Asks whether each source can be used. Stops at the first answer that cannot be
 * had and rejects with it, or with everything that stayed without an answer.
 */
export async function checkSources(
  sources: readonly LibrarySource[],
  options: {
    config: () => DocDisplayConfig;
    signal: AbortSignal;
    cached?: boolean;
    observer?: SourceObserver;
  }
): Promise<LibrarySource[]> {
  const { config, signal, cached, observer } = options;
  const silence = new AbortController();
  const lifetime = AbortSignal.any([signal, silence.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waitForAnswer = () => {
    clearTimeout(timer);
    timer = setTimeout(() => silence.abort(), ANSWER_TIMEOUT);
  };
  const queue = [...sources];
  const unavailable: LibrarySource[] = [];
  const unchecked: LibrarySource[] = [];
  let failed = false;
  const work = async () => {
    while (!unchecked.length) {
      const source = queue.shift();
      if (!source) return;
      try {
        const available = await withDraftAbort(
          (async () =>
            config().isSourceAvailable(
              source,
              lifetime,
              ...(cached ? [{ cached }] : [])
            ))(),
          lifetime
        );
        waitForAnswer();
        if (!available) unavailable.push(source);
        observer?.answer(source, available);
      } catch {
        if (!failed) unchecked.push(source);
        if (silence.signal.aborted) return;
        failed = true;
        silence.abort();
      }
    }
  };
  waitForAnswer();
  try {
    await Promise.all(
      Array.from({ length: Math.min(PARALLEL_CHECKS, sources.length) }, work)
    );
  } finally {
    clearTimeout(timer);
    observer?.end();
  }
  signal.throwIfAborted();
  if (unchecked.length) throw new SourcesUncheckedError(unchecked);
  return unavailable;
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

/**
 * The documents, tags and collections of one message. They are checked before it
 * is sent and before each retry, which can happen after the view that sent it
 * was replaced. Files are part of the message and need no check.
 */
export class MessageSources implements AIChatSourceCheck {
  private checked: readonly LibrarySource[] = [];

  constructor(
    private readonly options: {
      runtime: AIChatRuntime;
      config: () => DocDisplayConfig;
      items: readonly AIChatScopeSelector[];
      docIds: readonly string[];
      /** Whether the user took a document out of the draft since. */
      isDocRemoved?: (docId: string) => boolean;
      observe?: (
        sources: readonly LibrarySource[]
      ) => SourceObserver | undefined;
    }
  ) {}

  get isEmpty() {
    const { items, docIds } = this.options;
    return !items.length && !docIds.length;
  }

  /** Files alone are ready at once. */
  get needsAnswer() {
    const { items, docIds } = this.options;
    return docIds.length > 0 || items.some(item => toLibrarySource(item));
  }

  /** False when the user removed something while it was checked. */
  isComplete(plan: AIChatSourcePlan) {
    const { items, docIds } = this.options;
    return (
      plan.items.size === items.length && plan.docIds.length === docIds.length
    );
  }

  private remaining() {
    const { runtime, items, docIds, isDocRemoved } = this.options;
    const selected = runtime.getSnapshot().composer.scopeSelection.items;
    const keys = new Set(
      selected.map(item => {
        const source = toLibrarySource(item);
        return source && sourceKey(source);
      })
    );
    return {
      items: items.filter(item => {
        const source = toLibrarySource(item);
        return source
          ? keys.has(sourceKey(source))
          : selected.some(
              other =>
                other === item ||
                (other.kind === 'file' &&
                  item.kind === 'file' &&
                  other.file === item.file)
            );
      }),
      docIds: docIds.filter(docId => !isDocRemoved?.(docId)),
    };
  }

  async resolve(signal: AbortSignal): Promise<AIChatSourcePlan> {
    const { config, observe } = this.options;
    const { items, docIds } = this.remaining();
    const sources = new Map<string, LibrarySource>();
    for (const source of [
      ...items.map(toLibrarySource),
      ...docIds.map(id => ({ kind: 'doc' as const, id })),
    ])
      if (source) sources.set(sourceKey(source), source);
    const checked = [...sources.values()];
    const unavailable = await checkSources(checked, {
      config,
      signal,
      observer: observe?.(checked),
    });
    if (unavailable.length) throw new SourcesUnavailableError(unavailable);
    this.checked = checked;
    this.assertPresent();
    // Removing a source while it is checked withdraws it from the message.
    const current = this.remaining();
    return {
      items: new Map(
        items
          .filter(item => current.items.includes(item))
          .map(item => {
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
      docIds: docIds.filter(docId => current.docIds.includes(docId)),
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
