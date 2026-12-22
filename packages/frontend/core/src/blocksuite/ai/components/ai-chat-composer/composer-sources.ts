import type { AIDraft } from '@affine/core/modules/ai-button';
import { withDraftAbort } from '@affine/core/modules/ai-button/services/ai-draft-async';
import {
  type AIDraftFileSource,
  type AIDraftSource,
  DRAFT_CONTEXT_LIMITS,
} from '@affine/core/modules/ai-button/services/ai-draft-context';

import type { AIChatRuntime, AIChatScopeSelector } from '../../runtime/chat';
import type { DocDisplayConfig } from '../ai-chat-chips';

const CHECK_TIMEOUT = 15000;
const NO_ITEMS: readonly AIChatScopeSelector[] = [];
const NO_SOURCES: readonly AIDraftSource[] = [];

/** Keeps one identity for a file across saves, reloads and remounts. */
const fileIds = new WeakMap<File, string>();
/** Selections the server already has. They are not part of the draft anymore. */
const delivered = new WeakSet<AIChatScopeSelector>();

const sourceKey = ({ kind, id }: Pick<AIDraftSource, 'kind' | 'id'>) =>
  `${kind}:${id}`;

const signature = (sources: readonly AIDraftSource[]) =>
  JSON.stringify(sources.map(({ kind, id, name }) => [kind, id, name]));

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
      let id = fileIds.get(file);
      if (!id) {
        id = crypto.randomUUID();
        fileIds.set(file, id);
      }
      return {
        kind: 'file',
        id,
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
  readonly saved: string | undefined;
};

export type CapturedSources = {
  /**
   * Checks every captured source again and reads the current documents of tags
   * and collections. Resolves to undefined when nothing may be sent.
   */
  resolve(
    signal: AbortSignal
  ): Promise<ReadonlyMap<AIChatScopeSelector, readonly string[]> | undefined>;
  /** The server has the message, so the draft must not offer it again. */
  consume(): void;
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
    generating: boolean;
  };
  private missing: MissingFile[] = [];
  private readonly unavailable = new Set<string>();
  private readonly removed = new Set<string>();
  private readonly checks = new Map<string, object>();

  constructor(
    private readonly options: {
      runtime: AIChatRuntime;
      draft: AIDraft | undefined;
      config: () => DocDisplayConfig;
      isCurrent: () => boolean;
      signal: AbortSignal;
      onChange: () => void;
    }
  ) {}

  /** The runtime can still hold the selection of an account that signed out. */
  private get items() {
    if (!this.options.isCurrent()) return NO_ITEMS;
    return this.options.runtime.getSnapshot().composer.scopeSelection.items;
  }

  private get generating() {
    const { status } = this.options.runtime.getSnapshot();
    return status === 'loading' || status === 'transmitting';
  }

  get missingFiles(): readonly MissingFile[] {
    return this.options.isCurrent() ? this.missing : [];
  }

  /** True while a selected source cannot be used. Sending waits for the user. */
  get blocked() {
    return this.missingFiles.length > 0 || this.items.some(this.isUnavailable);
  }

  readonly isUnavailable = (item: AIChatScopeSelector) => {
    const source = toSource(item);
    return !!source && this.unavailable.has(sourceKey(source));
  };

  /** The selection as the user sees it. Stable while it does not change. */
  list(): readonly AIDraftSource[] {
    if (!this.options.isCurrent()) return NO_SOURCES;
    const { generating } = this;
    const sources = this.items
      .filter(item => {
        if (generating) return !delivered.has(item);
        // It stayed selected after the answer, so it is for the next message.
        delivered.delete(item);
        return true;
      })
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
    const { items, generating, observed } = this;
    if (observed?.items === items && observed.generating === generating) return;
    this.observed = { items, generating };
    const selected = new Set(
      items.map(toSource).map(source => source && sourceKey(source))
    );
    for (const key of this.unavailable) {
      if (!selected.has(key)) this.unavailable.delete(key);
    }
    this.persist();
  };

  private persist() {
    const { draft, isCurrent } = this.options;
    // Saving before the restore would replace sources nobody has seen yet.
    if (!draft || !this.restored || this.applying || !isCurrent()) return;
    const sources = this.list();
    const key = signature(sources);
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

  async restore(inherited?: CarriedSources) {
    const { draft, isCurrent } = this.options;
    if (!draft) return;
    if (inherited) {
      this.inherited = inherited;
      if (isCurrent()) this.apply(inherited.sources, inherited.saved);
      return;
    }
    try {
      const { sources } = await draft.getDraft();
      if (isCurrent()) this.apply(sources ?? []);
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
    this.unavailable.clear();
    this.removed.clear();
    this.checks.clear();
    this.apply(sources);
  }

  private apply(
    sources: readonly AIDraftSource[],
    saved: string | undefined = signature(sources)
  ) {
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
          fileIds.set(file, source.id);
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
    this.removed.clear();
    this.saved = saved;
    onChange();
    this.persist();
    this.recheck().catch(() => {});
  }

  private toItem(
    source: Exclude<AIDraftSource, AIDraftFileSource>
  ): AIChatScopeSelector {
    const { id, name } = source;
    const config = this.options.config();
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

  removeMissing(placeholder: File) {
    this.missing = this.missing.filter(
      missing => missing.placeholder !== placeholder
    );
    this.options.onChange();
    this.persist();
  }

  readonly removeUnavailable = () => {
    if (!this.options.isCurrent()) return;
    this.missing = [];
    for (const item of this.items.filter(this.isUnavailable))
      this.dispatch('removeScopeSelector', item);
    this.options.onChange();
    this.persist();
  };

  /** Rejects when a source could not be checked; its last state is kept. */
  readonly recheck = async () => {
    await this.check(this.items, this.options.signal);
  };

  private async check(
    items: readonly AIChatScopeSelector[],
    signal: AbortSignal
  ) {
    const { config, isCurrent, onChange } = this.options;
    const results = await Promise.allSettled(
      items.map(async item => {
        const source = toSource(item);
        // The bytes of a file are already here.
        if (!source || source.kind === 'file') return true;
        const key = sourceKey(source);
        const token = {};
        this.checks.set(key, token);
        const available = await withDraftAbort(
          config().isSourceAvailable(
            { kind: source.kind, id: source.id },
            signal
          ),
          signal
        );
        if (isCurrent() && this.checks.get(key) === token) {
          this.checks.delete(key);
          const changed = available
            ? this.unavailable.delete(key)
            : this.items.includes(item) &&
              !this.unavailable.has(key) &&
              !!this.unavailable.add(key);
          if (changed) onChange();
        }
        return available;
      })
    );
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
    return results.every(
      result => result.status === 'fulfilled' && result.value
    );
  }

  /** Returns undefined when nothing is selected. */
  capture(): CapturedSources | undefined {
    const { items } = this;
    if (!items.length) return;
    return {
      resolve: async signal => {
        const available = await this.check(
          items,
          AbortSignal.any([
            signal,
            this.options.signal,
            AbortSignal.timeout(CHECK_TIMEOUT),
          ])
        );
        if (!available || !this.options.isCurrent()) return;
        const { items: selected } = this;
        // Removing a source while it is checked withdraws it from the message.
        if (!items.every(item => selected.includes(item))) return;
        const config = this.options.config();
        const docIds = new Map<AIChatScopeSelector, readonly string[]>();
        for (const item of items) {
          if (item.kind === 'tag')
            docIds.set(item, config.getTagPageIds(item.tagId));
          else if (item.kind === 'collection')
            docIds.set(item, config.getCollectionPageIds(item.collectionId));
        }
        return docIds;
      },
      consume: () => {
        for (const item of items) delivered.add(item);
        this.persist();
      },
    };
  }
}
