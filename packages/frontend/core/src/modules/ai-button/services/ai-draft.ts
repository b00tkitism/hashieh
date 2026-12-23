import {
  type ReadonlySignal,
  signal as createSignal,
} from '@preact/signals-core';
import { LiveData, Service } from '@toeverything/infra';

import type { ServerService } from '../../cloud';
import type { CacheStorage, GlobalStateService } from '../../storage';
import { withDraftAbort } from './ai-draft-async';
import {
  type AIDraftContext,
  type AIDraftSource,
  type AIDraftSourceRecord,
  copyDraftContext,
  copyDraftSources,
  DRAFT_FIELDS,
  emptyDraftContext,
} from './ai-draft-context';
import {
  type DraftRecoveryReview,
  encodeDraftBytes,
  exportDraftRecovery,
  parseDraftRecovery,
  summarizeDraftRecovery,
  summarizeDraftSources,
} from './ai-draft-recovery';
import {
  AIDraftConflictError,
  type AIDraftRecord,
  type AIDraftStorage,
  type PreparedSource,
} from './ai-draft-storage';
import { AIPendingInbox } from './ai-pending-inbox';
import type { AIPendingStorage } from './ai-pending-storage';

export interface CacheFile {
  name: string;
  size: number;
  type: string;
  cacheKey: string;
}

export interface AIDraftState extends AIDraftContext {
  input: string;
  quote: string;
  markdown: string;
  images: File[];
  /** Documents, tags, collections and files the user added by hand. */
  sources?: AIDraftSource[];
}

export interface AIDraftGlobal extends AIDraftContext {
  input: string;
  quote: string;
  markdown: string;
  images: CacheFile[];
  sources?: AIDraftSourceRecord[];
}

export interface AIDraftSnapshot extends AIDraftState {
  missingImages: CacheFile[];
}

export interface AIDraft {
  readonly signal: AbortSignal;
  readonly pending: AIPendingInbox;
  readonly issue: ReadonlySignal<
    'storage' | 'conflict' | 'missing' | undefined
  >;
  /**
   * Changes that a storage failure kept out of the saved draft. `retry` tries
   * them again, and so do later saves for sources. With 'sources', only the
   * storage of the selected sources failed, and their files could be read.
   */
  readonly unsaved: ReadonlySignal<'sources' | 'other' | undefined>;
  readonly ready: ReadonlySignal<boolean>;
  isCurrent(): boolean;
  getDraft(): Promise<AIDraftSnapshot>;
  setDraft(
    data: Partial<AIDraftState>,
    options?: { discardMissing?: boolean; signal?: AbortSignal }
  ): Promise<void>;
  /** Saves the changes that could not be saved before. */
  retry(options?: { signal?: AbortSignal }): Promise<void>;
  exportDraft(
    data: AIDraftState,
    options?: {
      signal?: AbortSignal;
      /** Names of images and files that are too large for the exported file. */
      onOmitted?: (names: string[]) => void;
    }
  ): Promise<Blob>;
  prepareRecovery(
    file: Blob,
    options?: { signal?: AbortSignal }
  ): Promise<DraftRecoveryReview>;
  applyRecovery(
    review: DraftRecoveryReview,
    options?: { signal?: AbortSignal }
  ): Promise<AIDraftSnapshot>;
  hasLegacyDraft(): boolean;
  exportLegacyDraft(options?: { signal?: AbortSignal }): Promise<Blob>;
}

const FIRST_RETRY_DELAY = 5_000;
const LAST_RETRY_DELAY = 5 * 60_000;

/** Reads the files whose bytes are not saved yet. */
function prepareSources(
  sources: readonly AIDraftSource[],
  saved: readonly AIDraftSourceRecord[],
  signal: AbortSignal
): Promise<PreparedSource[]> {
  const ids = new Set(
    saved.flatMap(({ kind, id }) => (kind === 'file' ? [id] : []))
  );
  return Promise.all(
    sources.map(async value => {
      if (value.kind !== 'file') return { source: value };
      const { file, ...source } = value;
      return file && !ids.has(source.id)
        ? {
            source,
            bytes: await withDraftAbort(file.arrayBuffer(), signal),
          }
        : { source };
    })
  );
}

export class AIDraftService extends Service {
  readonly account$ = this.serverService.server.account$;
  private accountId = this.account$.value?.id ?? null;
  readonly owner$ = new LiveData({ accountId: this.accountId, revision: 0 });
  private controller = new AbortController();
  private disposed = false;

  constructor(
    private readonly storage: AIDraftStorage,
    private readonly serverService: ServerService,
    private readonly globalStateService: GlobalStateService,
    private readonly cacheStorage: CacheStorage,
    private readonly pendingStorage: AIPendingStorage
  ) {
    super();
    const subscription = this.account$.subscribe(() => this.syncAccount());
    this.disposables.push(() => subscription.unsubscribe());
  }

  private syncAccount() {
    if (this.disposed) return;
    const accountId = this.account$.value?.id ?? null;
    if (accountId === this.accountId) return;
    this.accountId = accountId;
    const previous = this.controller;
    this.controller = new AbortController();
    this.owner$.next({ accountId, revision: this.owner$.value.revision + 1 });
    previous.abort();
  }

  createDraft(
    workspaceId: string,
    docId?: string,
    expectedAccountId = this.account$.value?.id ?? null
  ): AIDraft {
    if (!workspaceId) throw new Error('AI draft workspace is required');
    this.syncAccount();
    const { server } = this.serverService;
    const key = JSON.stringify([
      server.baseUrl,
      server.id,
      expectedAccountId,
      workspaceId,
      docId ?? null,
    ]);
    const { signal } = this.controller;
    const isCurrent = () =>
      !this.disposed &&
      !signal.aborted &&
      expectedAccountId === (this.account$.value?.id ?? null);
    const assertCurrent = () => {
      if (!isCurrent())
        throw new DOMException('AI draft owner changed', 'AbortError');
    };
    let queue = Promise.resolve();
    let baseline: AIDraftRecord | undefined;
    let missingImages: CacheFile[] = [];
    const reviews = new WeakMap<
      DraftRecoveryReview,
      { state: AIDraftSnapshot; baseline: AIDraftRecord; expires: number }
    >();
    let reading: Promise<AIDraftSnapshot> | undefined;
    const issue = createSignal<'storage' | 'conflict' | 'missing' | undefined>(
      undefined
    );
    const ready = createSignal(false);
    const fields = DRAFT_FIELDS;
    const failedFields = new Set<keyof AIDraftState>();
    const unsaved = createSignal<'sources' | 'other' | undefined>(undefined);
    let retained: Partial<AIDraftState> = {};
    let storageRefused = false;
    let retryDelay = 0;
    let retryAt = 0;
    const updateUnsaved = () => {
      const count = Object.keys(retained).length;
      if (!retained.sources) retryDelay = retryAt = 0;
      unsaved.value = !count
        ? undefined
        : count === 1 && retained.sources && storageRefused && !needsReload
          ? 'sources'
          : 'other';
    };
    const forgetUnsaved = () => {
      retained = {};
      updateUnsaved();
    };
    let needsReload = false;
    const enqueue = <Value>(
      operation: (operationSignal: AbortSignal) => Promise<Value>,
      changed: 'read' | 'export' | readonly (keyof AIDraftState)[] = 'read',
      externalSignal?: AbortSignal
    ) => {
      const operationSignal = externalSignal
        ? AbortSignal.any([signal, externalSignal])
        : signal;
      let pending: typeof operation | undefined = operation;
      const release = () => {
        pending = undefined;
        operationSignal.removeEventListener('abort', release);
      };
      if (operationSignal.aborted) release();
      else operationSignal.addEventListener('abort', release, { once: true });
      const result = queue
        .then(() => {
          const run = pending;
          release();
          assertCurrent();
          operationSignal.throwIfAborted();
          if (!run)
            throw new DOMException(
              'AI draft operation was cancelled',
              'AbortError'
            );
          return run(operationSignal);
        })
        .catch(error => {
          if (isCurrent() && changed !== 'export' && !operationSignal.aborted) {
            if (changed === 'read') {
              needsReload = true;
              updateUnsaved();
            } else changed.forEach(field => failedFields.add(field));
            issue.value =
              error instanceof AIDraftConflictError ? 'conflict' : 'storage';
          }
          throw error;
        });
      queue = result.then(
        () => undefined,
        () => undefined
      );
      return withDraftAbort(result, operationSignal);
    };
    const save = (
      values: Partial<AIDraftState>,
      options?: { discardMissing?: boolean; signal?: AbortSignal },
      again = false
    ) => {
      const patch = { ...values };
      const changed = fields.filter(field => patch[field] !== undefined);
      return enqueue(
        async operationSignal => {
          if (again) {
            // A newer change can have been saved while this one waited.
            const replaced = changed.filter(
              field => retained[field] !== patch[field]
            );
            for (const field of replaced) {
              delete patch[field];
              changed.splice(changed.indexOf(field), 1);
            }
            if (!changed.length) return;
          }
          let prepared = false;
          try {
            if (!baseline) {
              const loaded = await this.storage.read(key, operationSignal);
              baseline = loaded.record;
              missingImages = loaded.state.missingImages.map(image => ({
                ...image,
              }));
            }
            const images = patch.images
              ? await Promise.all(
                  patch.images.map(async file => ({
                    name: file.name,
                    size: file.size,
                    type: file.type,
                    cacheKey: `${key}\0${crypto.randomUUID()}`,
                    bytes: await withDraftAbort(
                      file.arrayBuffer(),
                      operationSignal
                    ),
                  }))
                )
              : undefined;
            const sources = patch.sources
              ? await prepareSources(
                  patch.sources,
                  baseline.sources ?? [],
                  operationSignal
                )
              : undefined;
            assertCurrent();
            const previous = baseline;
            const retainedMissing =
              patch.images && options?.discardMissing ? [] : missingImages;
            prepared = true;
            const written = await this.storage.write(
              key,
              { ...patch, images, sources, missingImages: retainedMissing },
              baseline,
              operationSignal
            );
            assertCurrent();
            missingImages = retainedMissing;
            for (const field of changed) {
              failedFields.delete(field);
              delete retained[field];
            }
            const changedElsewhere = fields.filter(
              field =>
                patch[field] === undefined &&
                JSON.stringify(previous[field]) !==
                  JSON.stringify(written[field])
            );
            // This view never showed those values, so a later save of the same
            // field must still be refused.
            baseline = {
              ...written,
              ...Object.fromEntries(
                changedElsewhere.map(field => [field, previous[field]])
              ),
            };
            if (changedElsewhere.length) {
              needsReload = true;
              issue.value = 'conflict';
            } else if (
              !needsReload &&
              !failedFields.size &&
              (patch.images || issue.value !== 'missing')
            ) {
              issue.value = missingImages.length ? 'missing' : undefined;
            }
            updateUnsaved();
            if (ready.value || patch.images || !baseline.images.length)
              ready.value = true;
          } catch (error) {
            if (isCurrent() && !operationSignal.aborted) {
              for (const field of changed) delete retained[field];
              if (
                !(error instanceof AIDraftConflictError) &&
                !options?.discardMissing
              ) {
                retained = {
                  ...retained,
                  ...Object.fromEntries(
                    changed.map(field => [field, patch[field]])
                  ),
                };
                storageRefused = prepared;
                retryAt = retryDelay ? performance.now() + retryDelay : 0;
                retryDelay = Math.min(
                  retryDelay ? retryDelay * 2 : FIRST_RETRY_DELAY,
                  LAST_RETRY_DELAY
                );
              }
              updateUnsaved();
            }
            throw error;
          }
        },
        changed,
        options?.signal
      );
    };
    /**
     * Typing saves the text again by itself, but nothing repeats the sources.
     * Their files are not written again for every typed character.
     */
    const retryWhenDue = () => {
      const { sources } = retained;
      if (
        sources &&
        !needsReload &&
        isCurrent() &&
        performance.now() >= retryAt
      )
        save({ sources }, undefined, true).catch(() => {});
    };
    return {
      signal,
      pending: new AIPendingInbox(
        this.pendingStorage,
        {
          serverId: server.id,
          baseUrl: server.baseUrl,
          accountId: expectedAccountId,
          workspaceId,
          docId,
        },
        signal,
        isCurrent
      ),
      issue,
      unsaved,
      ready,
      isCurrent,
      getDraft: () => {
        if (!reading) {
          ready.value = false;
          reading = enqueue(async operationSignal => {
            const loaded = await this.storage.read(key, operationSignal);
            assertCurrent();
            baseline = loaded.record;
            missingImages = loaded.state.missingImages.map(image => ({
              ...image,
            }));
            needsReload = false;
            failedFields.clear();
            forgetUnsaved();
            issue.value = loaded.state.missingImages.length
              ? 'missing'
              : undefined;
            ready.value = true;
            return loaded.state;
          });
          const clear = () => {
            reading = undefined;
          };
          reading.then(clear, clear);
        }
        return reading.then(state => ({
          ...state,
          ...copyDraftContext(state),
          images: [...state.images],
          missingImages: state.missingImages.map(image => ({ ...image })),
          ...(state.sources
            ? { sources: copyDraftSources(state.sources) }
            : {}),
        }));
      },
      setDraft: (data, options) => {
        let context: Pick<AIDraftState, 'sources'> & AIDraftContext;
        try {
          context = {
            ...copyDraftContext(data),
            ...(data.sources
              ? { sources: copyDraftSources(data.sources) }
              : {}),
          };
        } catch (error) {
          const refused = fields.filter(field => data[field] !== undefined);
          return enqueue(
            async () => {
              for (const field of refused) delete retained[field];
              updateUnsaved();
              throw error;
            },
            refused,
            options?.signal
          );
        }
        const patch = {
          ...data,
          ...context,
          ...(data.images ? { images: [...data.images] } : {}),
        };
        const saving = save(patch, options);
        saving.then(retryWhenDue, () => {});
        return saving;
      },
      retry: async options => {
        if (unsaved.value) await save(retained, options, true);
        else if (issue.value === 'storage')
          throw new Error('AI draft cannot be saved again');
      },
      exportDraft: async (data, options) => {
        assertCurrent();
        const operationSignal = options?.signal
          ? AbortSignal.any([signal, options.signal])
          : signal;
        const exported = await exportDraftRecovery(
          { ...data, images: [...data.images] },
          missingImages,
          operationSignal,
          names => options?.onOmitted?.(names)
        );
        assertCurrent();
        return exported;
      },
      prepareRecovery: async (file, options) => {
        assertCurrent();
        const operationSignal = options?.signal
          ? AbortSignal.any([signal, options.signal])
          : signal;
        const state = await parseDraftRecovery(file, operationSignal);
        return enqueue(
          async operationSignal => {
            const target = await this.storage.read(key, operationSignal);
            assertCurrent();
            const review = Object.freeze({
              before: summarizeDraftRecovery(
                target.record,
                target.record.images.map(image => ({
                  ...image,
                  missing: target.state.missingImages.some(
                    missing => missing.cacheKey === image.cacheKey
                  ),
                })),
                summarizeDraftSources(target.state.sources)
              ),
              after: summarizeDraftRecovery(
                state,
                [
                  ...state.images.map(image => ({
                    name: image.name,
                    size: image.size,
                    type: image.type,
                    missing: false,
                  })),
                  ...state.missingImages.map(image => ({
                    ...image,
                    missing: true,
                  })),
                ],
                summarizeDraftSources(state.sources)
              ),
            });
            reviews.set(review, {
              state,
              baseline: target.record,
              expires: performance.now() + 5 * 60 * 1000,
            });
            return review;
          },
          'export',
          options?.signal
        );
      },
      applyRecovery: (review, options) => {
        const approved = reviews.get(review);
        reviews.delete(review);
        if (!approved || approved.expires <= performance.now())
          return Promise.reject(
            new Error('AI draft recovery review is no longer valid')
          );
        return enqueue(
          async operationSignal => {
            if (approved.expires <= performance.now())
              throw new Error('AI draft recovery review is no longer valid');
            const { state } = approved;
            const context = {
              ...emptyDraftContext(),
              ...copyDraftContext(state),
            };
            const images = await Promise.all(
              state.images.map(async file => ({
                name: file.name,
                size: file.size,
                type: file.type,
                cacheKey: `${key}\0${crypto.randomUUID()}`,
                bytes: await withDraftAbort(
                  file.arrayBuffer(),
                  operationSignal
                ),
              }))
            );
            const missing = state.missingImages.map(image => ({
              ...image,
              cacheKey: `${key}\0${crypto.randomUUID()}`,
            }));
            const sources = copyDraftSources(state.sources ?? []);
            const next = await this.storage.write(
              key,
              {
                ...context,
                sources: await prepareSources(sources, [], operationSignal),
                input: state.input,
                quote: state.quote,
                markdown: state.markdown,
                images,
                missingImages: missing,
                reviewRevision: approved.baseline.revision,
              },
              approved.baseline,
              operationSignal
            );
            assertCurrent();
            baseline = next;
            missingImages = missing;
            failedFields.clear();
            needsReload = false;
            forgetUnsaved();
            issue.value = missing.length ? 'missing' : undefined;
            ready.value = true;
            return {
              ...copyDraftContext(context),
              input: state.input,
              quote: state.quote,
              markdown: state.markdown,
              images: [...state.images],
              missingImages: missing.map(image => ({ ...image })),
              sources,
            };
          },
          'export',
          options?.signal
        );
      },
      hasLegacyDraft: () =>
        isCurrent() &&
        this.globalStateService.globalState.keys().includes('AIDrafts'),
      exportLegacyDraft: async options => {
        assertCurrent();
        const operationSignal = options?.signal
          ? AbortSignal.any([signal, options.signal])
          : signal;
        operationSignal.throwIfAborted();
        const legacy =
          this.globalStateService.globalState.get<AIDraftGlobal>('AIDrafts');
        if (!legacy || !Array.isArray(legacy.images))
          throw new Error('Legacy AI draft is unavailable');
        const attachments = [];
        for (const file of legacy.images) {
          assertCurrent();
          let bytes: ArrayBuffer | undefined;
          if (
            typeof file.cacheKey === 'string' &&
            file.cacheKey.startsWith('AIDraftFile:')
          ) {
            bytes = await withDraftAbort(
              this.cacheStorage.get<ArrayBuffer>(file.cacheKey),
              operationSignal
            ).catch(() => {
              operationSignal.throwIfAborted();
              return undefined;
            });
          }
          assertCurrent();
          let data: string | null = null;
          if (bytes instanceof ArrayBuffer) {
            data = encodeDraftBytes(bytes);
          }
          attachments.push({ ...file, data, missing: data === null });
        }
        assertCurrent();
        operationSignal.throwIfAborted();
        return new Blob(
          [
            JSON.stringify({
              format: 'affine-ai-draft-recovery',
              version: 1,
              owner: null,
              draft: legacy,
              attachments,
            }),
          ],
          { type: 'application/json' }
        );
      },
    };
  }

  override dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.controller.abort();
    super.dispose();
  }
}
