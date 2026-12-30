import type { AIDraft } from '@affine/core/modules/ai-button';
import {
  type AIDraftFileSource,
  type AIDraftSource,
  DRAFT_CONTEXT_LIMITS,
} from '@affine/core/modules/ai-button/services/ai-draft-context';

import type {
  AIChatRuntime,
  AIChatScopeSelector,
  AIChatSourceCheck,
} from '../../runtime/chat';
import type { DocDisplayConfig } from '../ai-chat-chips';
import type { LibrarySource } from '../ai-chat-chips/type';
import {
  checkSources,
  getFileId,
  itemKey,
  type MessageSources,
  setFileId,
  sourceKey,
  sourceName,
  type SourceObserver,
  SourcesUnavailableError,
  SourcesUncheckedError,
  toLibrarySource,
} from './message-sources';

const NO_ITEMS: readonly AIChatScopeSelector[] = [];
const NO_SOURCES: readonly AIDraftSource[] = [];

const signature = (sources: readonly AIDraftSource[]) =>
  JSON.stringify(sources.map(({ kind, id, name }) => [kind, id, name]));
/** A renamed document is no change of the selection. */
const identity = (sources: readonly AIDraftSource[]) =>
  JSON.stringify(sources.map(sourceKey));

function toSource(item: AIChatScopeSelector): AIDraftSource | undefined {
  const named = (kind: 'doc' | 'tag' | 'collection', id: string) => ({
    kind,
    id,
    name: ('name' in item ? (item.name ?? '') : '').slice(
      0,
      DRAFT_CONTEXT_LIMITS.nameCharacters
    ),
  });
  switch (item.kind) {
    case 'doc':
      return named('doc', item.docId);
    case 'tag':
      return named('tag', item.tagId);
    case 'collection':
      return named('collection', item.collectionId);
    case 'file': {
      const { file } = item;
      return {
        kind: 'file',
        id: getFileId(file),
        name: file.name,
        size: file.size,
        type: file.type,
        file,
      };
    }
    default:
      // Nothing in the interface adds these to the composer.
      return undefined;
  }
}

export type MissingFile = {
  readonly source: AIDraftFileSource;
  /** Only names the chip. It never reaches the runtime. */
  readonly placeholder: File;
};

type CarriedSources = {
  readonly sources: readonly AIDraftSource[];
  /** Undefined when they could not be saved. */
  readonly saved: string | undefined;
};

type CarriedState = {
  readonly sources: CarriedSources | undefined;
  readonly answers: ReadonlyMap<string, boolean>;
};

/** One entry of the list of sources that keep a message from being sent. */
export type BlockingSource = {
  readonly key: string;
  readonly kind: AIDraftSource['kind'];
  readonly name: string;
  readonly remove: () => void;
};

/**
 * Keeps the sources selected in the composer in the saved draft. The runtime
 * stays the owner of the selection; this follows it and never uploads or sends.
 */
export class ComposerSources {
  private restored = false;
  private applying = false;
  private saved: string | undefined;
  private inherited?: CarriedSources;
  private listed: { key: string; sources: readonly AIDraftSource[] } = {
    key: signature([]),
    sources: [],
  };
  private observed?: {
    items: readonly AIChatScopeSelector[];
    sentItems: readonly AIChatScopeSelector[] | undefined;
    error: Error | null;
  };
  private missing: MissingFile[] = [];
  /** The last answer for each selected source: whether it can be used. */
  private readonly answers: Map<string, boolean>;
  private readonly removed = new Set<string>();
  /** The newest unanswered check of each source. */
  private readonly checks = new Map<string, number>();
  /** The check that gave the last answer for each source. */
  private readonly answeredBy = new Map<string, number>();
  private lastCheck = 0;
  /** Answers of this check and of all before it are about an older selection. */
  private outdatedCheck = 0;
  private checking = new AbortController();
  /** The message whose sources are checked before its first attempt. */
  private preparing?: MessageSources;

  constructor(
    private readonly options: {
      runtime: AIChatRuntime;
      draft: AIDraft | undefined;
      config: () => DocDisplayConfig;
      /** Documents that belong to the draft without being selected by hand. */
      references: () => readonly string[];
      /** The keys of everything selected without being an item of the runtime. */
      contextKeys: () => ReadonlySet<string>;
      removeReferences: (docIds: readonly string[]) => void;
      isCurrent: () => boolean;
      signal: AbortSignal;
      onChange: () => void;
      previous?: CarriedState;
    }
  ) {
    this.inherited = options.previous?.sources;
    this.answers = new Map(options.previous?.answers);
  }

  /** The runtime can still hold the selection of an account that signed out. */
  private get items() {
    if (!this.options.isCurrent()) return NO_ITEMS;
    return this.options.runtime.getSnapshot().composer.scopeSelection.items;
  }

  get missingFiles(): readonly MissingFile[] {
    return this.options.isCurrent() ? this.missing : [];
  }

  private get references() {
    return this.options.isCurrent() ? this.options.references() : [];
  }

  /** Everything whose availability can change. */
  private get librarySources() {
    const sources = new Map<string, LibrarySource>();
    for (const item of this.items) {
      const source = toLibrarySource(item);
      if (source) sources.set(sourceKey(source), source);
    }
    for (const id of this.references) {
      const source = { kind: 'doc', id } as const;
      sources.set(sourceKey(source), source);
    }
    return [...sources.values()];
  }

  /** True while a selected source cannot be used. Sending waits for the user. */
  get blocked() {
    return (
      this.missingFiles.length > 0 ||
      this.librarySources.some(this.isUnavailable)
    );
  }

  readonly isUnavailable = (source: LibrarySource) =>
    this.answers.get(sourceKey(source)) === false;

  /** What the user has to remove or make available again. */
  get blocking(): readonly BlockingSource[] {
    const names = new Map(
      this.list().map(source => [sourceKey(source), source.name])
    );
    return [
      ...this.missingFiles.map(({ source, placeholder }) => ({
        key: sourceKey(source),
        kind: source.kind,
        name: source.name,
        remove: () => this.removeMissing(placeholder),
      })),
      ...this.librarySources.filter(this.isUnavailable).map(source => ({
        key: sourceKey(source),
        kind: source.kind,
        name: sourceName(
          this.options.config(),
          source,
          names.get(sourceKey(source))
        ),
        remove: () => this.removeSources([source]),
      })),
    ];
  }

  /** The selection as the user sees it. Stable while it does not change. */
  list(): readonly AIDraftSource[] {
    if (!this.options.isCurrent()) return NO_SOURCES;
    // The server has these, so the draft must not offer them again.
    const { sentItems } = this.options.runtime.getSnapshot();
    const sources = this.items
      .filter(item => !sentItems?.includes(item))
      .map(toSource)
      .filter(source => source !== undefined);
    sources.push(...this.missing.map(({ source }) => source));
    const key = signature(sources);
    if (key !== this.listed.key) this.listed = { key, sources };
    return this.listed.sources;
  }

  /** Follows the runtime. Called for every chunk, so it returns early. */
  readonly sync = () => {
    if (!this.options.isCurrent()) return;
    const { items, observed } = this;
    const { error, sentItems } = this.options.runtime.getSnapshot();
    if (
      observed?.items === items &&
      observed.sentItems === sentItems &&
      observed.error === error
    )
      return;
    this.observed = { items, sentItems, error };
    this.forgetRemoved();
    this.persist();
    if (error !== observed?.error && error instanceof SourcesUnavailableError)
      this.markUnavailable(error.sources);
  };

  private forgetRemoved() {
    const selected = new Set(this.librarySources.map(sourceKey));
    for (const key of this.answers.keys()) {
      if (!selected.has(key)) this.answers.delete(key);
    }
  }

  /** The documents of the draft changed. They are checked when they are new. */
  readonly syncReferences = () => {
    if (!this.options.isCurrent()) return;
    this.forgetRemoved();
    this.checkNew(this.references.map(id => ({ kind: 'doc', id })));
  };

  private persist() {
    const { draft, isCurrent } = this.options;
    // Saving before the restore would replace sources nobody has seen yet.
    if (!draft || !this.restored || this.applying || !isCurrent()) return;
    const sources = this.list();
    const key = identity(sources);
    if (key === this.saved) return;
    this.saved = key;
    draft.setDraft({ sources: [...sources] }).catch(() => {
      if (this.saved === key) this.saved = undefined;
      if (isCurrent()) console.warn('AI draft sources could not be saved.');
    });
  }

  /**
   * What the next binding of the same draft continues with. Reading the draft
   * again would accept changes of another tab that the user has not seen.
   */
  get carried(): CarriedSources | undefined {
    return this.restored
      ? { sources: this.listed.sources, saved: this.saved }
      : this.inherited;
  }

  /** What is known about the selection, for the next binding of this draft. */
  get state(): CarriedState {
    return { sources: this.carried, answers: this.answers };
  }

  async restore() {
    const { inherited } = this;
    const { draft, isCurrent } = this.options;
    if (!draft) return;
    if (inherited) {
      if (isCurrent()) this.apply(inherited);
      return;
    }
    try {
      const { sources = [] } = await draft.getDraft();
      if (isCurrent()) this.apply({ sources, saved: identity(sources) });
    } catch {
      if (isCurrent()) console.warn('AI draft sources could not be restored.');
    }
  }

  /** Shows exactly these sources, after a reload or a reviewed recovery. */
  replace(sources: readonly AIDraftSource[]) {
    if (!this.options.isCurrent()) return;
    this.applying = true;
    try {
      for (const item of this.items) {
        if (toSource(item)) this.dispatch('removeScopeSelector', item);
      }
    } finally {
      this.applying = false;
    }
    this.missing = [];
    this.answers.clear();
    this.removed.clear();
    this.checks.clear();
    this.outdatedCheck = this.lastCheck;
    this.apply({ sources, saved: identity(sources) });
  }

  /** Replaces the names a recovery file claimed by the ones known here. */
  saveNames(sources: readonly AIDraftSource[]) {
    if (signature(this.list()) === signature(sources)) return;
    this.saved = undefined;
    this.persist();
  }

  private apply({ sources, saved }: CarriedSources) {
    const { isCurrent, onChange } = this.options;
    const present = new Set([
      ...this.items.map(toSource).map(source => source && sourceKey(source)),
      ...this.missing.map(({ source }) => sourceKey(source)),
    ]);
    this.applying = true;
    try {
      for (const source of sources) {
        const key = sourceKey(source);
        if (present.has(key) || this.removed.has(key)) continue;
        if (source.kind === 'file') {
          const { file, name, type } = source;
          if (!file) {
            const placeholder = new File([], name, { type });
            this.missing = [...this.missing, { source, placeholder }];
            continue;
          }
          setFileId(file, source.id);
          this.dispatch('addScopeSelector', { kind: 'file', file });
        } else {
          this.dispatch('addScopeSelector', this.toItem(source));
        }
        if (!isCurrent()) return;
      }
    } finally {
      this.applying = false;
    }
    this.restored = true;
    // From here on this keeps its own list. The old one can hold large files.
    this.inherited = undefined;
    this.removed.clear();
    this.saved = saved;
    onChange();
    this.persist();
    this.checkNew(this.librarySources);
  }

  private toItem(
    source: Exclude<AIDraftSource, AIDraftFileSource>
  ): AIChatScopeSelector {
    const { id } = source;
    const config = this.options.config();
    const name = sourceName(config, source, source.name);
    switch (source.kind) {
      case 'doc':
        return { kind: 'doc', docId: id, name };
      case 'tag':
        return {
          kind: 'tag',
          tagId: id,
          name,
          docIds: config.getTagPageIds(id),
        };
      case 'collection':
        return {
          kind: 'collection',
          collectionId: id,
          name,
          docIds: config.getCollectionPageIds(id),
        };
    }
  }

  private dispatch(
    type: 'addScopeSelector' | 'removeScopeSelector',
    item: AIChatScopeSelector
  ) {
    this.options.runtime.dispatch({ type, item }).catch(() => {
      console.warn('AI chat sources could not be updated.');
    });
  }

  /** A removal wins over a restore that is still reading the saved draft. */
  noteRemoval(item: AIChatScopeSelector) {
    const source = toSource(item);
    if (source && !this.restored) this.removed.add(sourceKey(source));
  }

  /** Follows what the user removes until the returned function is called. */
  prepare(message: MessageSources) {
    this.preparing = message;
    return () => {
      if (this.preparing === message) this.preparing = undefined;
    };
  }

  /**
   * Makes a change of the user, who adds or removes these sources. Only this
   * changes a message without an answer: it loses what the composer held of it,
   * and gets back what is added again. Replacing the whole selection is about
   * the next message, and so is removing what was selected for that one.
   */
  change<Result>(keys: readonly string[], apply: () => Result): Result {
    const { isCurrent, runtime, contextKeys } = this.options;
    if (!isCurrent()) return apply();
    const { preparing } = this;
    const question = runtime.getComposerQuestion();
    const messages = [preparing, question].filter(
      message => message !== undefined
    );
    const listHeld = (message: AIChatSourceCheck) =>
      new Set(
        keys.filter(key => message.isHeld(key, this.items, contextKeys()))
      );
    const previousItems = new Set(this.items);
    const previouslyHeld = messages.map(listHeld);
    const result = apply();
    if (!isCurrent()) return result;
    for (const [index, message] of messages.entries()) {
      const held = listHeld(message);
      for (const key of keys) {
        const added = this.items.find(
          item => !previousItems.has(item) && itemKey(item) === key
        );
        const isTaken = previouslyHeld[index].has(key) && !held.has(key);
        if (!added && !isTaken) continue;
        const isIncluded = !!added;
        if (message === preparing) message.setIncluded(key, isIncluded, added);
        else
          runtime
            .dispatch({ type: 'setRetrySource', key, isIncluded, item: added })
            .catch(() => {});
      }
    }
    return result;
  }

  removeMissing(placeholder: File) {
    this.missing = this.missing.filter(
      missing => missing.placeholder !== placeholder
    );
    this.options.onChange();
    this.persist();
  }

  private removeSources(sources: readonly LibrarySource[]) {
    if (!this.options.isCurrent()) return;
    const keys = new Set(sources.map(sourceKey));
    this.change([...keys], () => {
      for (const item of this.items) {
        const source = toLibrarySource(item);
        if (source && keys.has(sourceKey(source)))
          this.dispatch('removeScopeSelector', item);
      }
      const removed = this.references.filter(id =>
        keys.has(sourceKey({ kind: 'doc', id }))
      );
      if (removed.length) this.options.removeReferences(removed);
    });
    this.forgetRemoved();
    this.options.onChange();
    this.persist();
  }

  readonly removeUnavailable = () => {
    if (!this.options.isCurrent()) return;
    this.missing = [];
    this.removeSources(this.librarySources.filter(this.isUnavailable));
  };

  private setAnswers(sources: readonly LibrarySource[], available: boolean) {
    const selected = new Set(this.librarySources.map(sourceKey));
    let changed = false;
    for (const source of sources) {
      const key = sourceKey(source);
      if (!selected.has(key)) continue;
      changed ||= (this.answers.get(key) ?? true) !== available;
      this.answers.set(key, available);
    }
    if (changed) this.options.onChange();
  }

  markUnavailable(sources: readonly LibrarySource[]) {
    if (!this.options.isCurrent()) return;
    const check = ++this.lastCheck;
    for (const source of sources) this.answeredBy.set(sourceKey(source), check);
    this.setAnswers(sources, false);
  }

  /**
   * A late answer is shown unless a newer check has answered already, so a slow
   * connection is not forgotten just because something else was asked since.
   */
  readonly observe = (sources: readonly LibrarySource[]): SourceObserver => {
    const check = ++this.lastCheck;
    for (const source of sources) this.checks.set(sourceKey(source), check);
    return {
      answer: (source, available) => {
        const key = sourceKey(source);
        const newest = Math.max(
          this.answeredBy.get(key) ?? 0,
          this.outdatedCheck
        );
        if (!this.options.isCurrent() || check <= newest) return;
        this.answeredBy.set(key, check);
        this.setAnswers([source], available);
      },
      end: () => {
        for (const source of sources) {
          const key = sourceKey(source);
          if (this.checks.get(key) === check) this.checks.delete(key);
        }
      },
    };
  };

  private async check(sources: readonly LibrarySource[], cached: boolean) {
    const { config } = this.options;
    if (!sources.length) return;
    const { unchecked } = await checkSources(sources, {
      config,
      signal: AbortSignal.any([this.options.signal, this.checking.signal]),
      cached,
      observer: this.observe(sources),
    });
    if (unchecked.length) throw new SourcesUncheckedError(unchecked);
  }

  /** Rejects when a source could not be checked; its last state is kept. */
  readonly recheck = () => {
    // This asks for everything again, so nothing else has to stay open.
    this.checking.abort();
    this.checking = new AbortController();
    return this.check(this.librarySources, false);
  };

  /** Every message asks again, so here an earlier permission is enough. */
  private checkNew(sources: readonly LibrarySource[]) {
    const unknown = sources.filter(source => {
      const key = sourceKey(source);
      return !this.answers.has(key) && !this.checks.has(key);
    });
    this.check(unknown, true).catch(() => {});
  }

  /** Returns undefined while the selection does not belong to this view. */
  capture(): readonly AIChatScopeSelector[] | undefined {
    return this.options.isCurrent() ? this.items : undefined;
  }
}
