import { Service } from '@toeverything/infra';
import {
  type DBSchema,
  type IDBPDatabase,
  type IDBPTransaction,
  openDB,
} from 'idb';

import type {
  AIDraftGlobal,
  AIDraftSnapshot,
  AIDraftState,
  CacheFile,
} from './ai-draft';
import { withDraftAbort } from './ai-draft-async';
import { copyDraftContext, DRAFT_FIELDS } from './ai-draft-context';

export interface AIDraftRecord extends AIDraftGlobal {
  version: 1 | 2;
  revision: number;
}

type PreparedImage = CacheFile & { bytes: ArrayBuffer };
type DraftPatch = Omit<Partial<AIDraftState>, 'images'> & {
  images?: PreparedImage[];
  missingImages?: CacheFile[];
  reviewRevision?: number;
};

interface DraftDatabase extends DBSchema {
  drafts: { key: string; value: AIDraftRecord };
  files: { key: string; value: ArrayBuffer };
}

export class AIDraftConflictError extends Error {
  constructor() {
    super('The saved AI draft changed in another view');
    this.name = 'AIDraftConflictError';
  }
}

const emptyRecord = (): AIDraftRecord => ({
  version: 1,
  revision: 0,
  input: '',
  quote: '',
  markdown: '',
  images: [],
});

function validFileSize(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function validateRecord(record: AIDraftRecord, key: string) {
  if (
    (record.version !== 1 && record.version !== 2) ||
    !Number.isSafeInteger(record.revision) ||
    record.revision < 0 ||
    !['input', 'quote', 'markdown'].every(
      field => typeof record[field as keyof AIDraftRecord] === 'string'
    ) ||
    !Array.isArray(record.images) ||
    !record.images.every(
      image =>
        image &&
        typeof image.cacheKey === 'string' &&
        image.cacheKey.startsWith(`${key}\0`) &&
        typeof image.name === 'string' &&
        typeof image.type === 'string' &&
        validFileSize(image.size)
    )
  ) {
    throw new Error('AI draft metadata is invalid');
  }
  copyDraftContext(record);
  return record;
}

export class AIDraftStorage extends Service {
  private database?: Promise<IDBPDatabase<DraftDatabase>>;
  private readonly controller = new AbortController();

  constructor(private readonly databaseName = 'affine-ai-drafts') {
    super();
  }

  private async run<Mode extends 'readonly' | 'readwrite', Value>(
    mode: Mode,
    signal: AbortSignal,
    operation: (
      transaction: IDBPTransaction<DraftDatabase, ['drafts', 'files'], Mode>
    ) => Promise<Value>
  ) {
    const lifetime = AbortSignal.any([signal, this.controller.signal]);
    lifetime.throwIfAborted();
    const opening: Promise<IDBPDatabase<DraftDatabase>> = (this.database ??=
      openDB<DraftDatabase>(this.databaseName, 1, {
        upgrade: database => {
          database.createObjectStore('drafts');
          database.createObjectStore('files');
        },
        blocking: () => {
          if (this.database === opening) this.database = undefined;
          opening.then(database => database.close()).catch(() => {});
        },
        terminated: () => {
          if (this.database === opening) this.database = undefined;
        },
      }).catch(error => {
        if (this.database === opening) this.database = undefined;
        throw error;
      }));
    const database = await withDraftAbort(opening, lifetime);
    lifetime.throwIfAborted();
    const transaction = database.transaction(['drafts', 'files'], mode);
    const abort = () => {
      try {
        transaction.abort();
      } catch {}
    };
    lifetime.addEventListener('abort', abort, { once: true });
    try {
      const [result] = await Promise.all([
        operation(transaction),
        transaction.done,
      ]);
      lifetime.throwIfAborted();
      return result;
    } catch (error) {
      abort();
      await transaction.done.catch(() => {});
      throw error;
    } finally {
      lifetime.removeEventListener('abort', abort);
    }
  }

  read(key: string, signal: AbortSignal) {
    return this.run('readonly', signal, async transaction => {
      const record = validateRecord(
        (await transaction.objectStore('drafts').get(key)) ?? emptyRecord(),
        key
      );
      const images: File[] = [];
      const missingImages: CacheFile[] = [];
      for (const image of record.images) {
        const bytes = await transaction
          .objectStore('files')
          .get(image.cacheKey);
        if (bytes instanceof ArrayBuffer && bytes.byteLength === image.size) {
          images.push(new File([bytes], image.name, { type: image.type }));
        } else {
          missingImages.push({ ...image });
        }
      }
      const state: AIDraftSnapshot = {
        ...copyDraftContext(record),
        input: record.input,
        quote: record.quote,
        markdown: record.markdown,
        images,
        missingImages,
      };
      return { record, state };
    });
  }

  write(
    key: string,
    patch: DraftPatch,
    baseline: AIDraftRecord,
    signal: AbortSignal
  ) {
    return this.run('readwrite', signal, async transaction => {
      const drafts = transaction.objectStore('drafts');
      const files = transaction.objectStore('files');
      const previous = validateRecord(
        (await drafts.get(key)) ?? emptyRecord(),
        key
      );
      if (
        patch.reviewRevision !== undefined &&
        patch.reviewRevision !== previous.revision
      )
        throw new AIDraftConflictError();
      for (const field of DRAFT_FIELDS) {
        if (patch[field] === undefined) continue;
        if (
          JSON.stringify(previous[field]) !== JSON.stringify(baseline[field]) &&
          patch[field] !== previous[field]
        ) {
          throw new AIDraftConflictError();
        }
      }
      const next: AIDraftRecord = {
        ...copyDraftContext({
          ...previous,
          ...Object.fromEntries(
            Object.entries(patch).filter(([, value]) => value !== undefined)
          ),
        }),
        version: 2,
        revision: previous.revision + 1,
        input: patch.input ?? previous.input,
        quote: patch.quote ?? previous.quote,
        markdown: patch.markdown ?? previous.markdown,
        images: patch.images
          ? [
              ...patch.images.map(({ bytes: _bytes, ...image }) => image),
              ...(patch.missingImages ?? []),
            ]
          : previous.images,
      };
      validateRecord(next, key);
      if (patch.images) {
        for (const image of patch.images) {
          if (
            !(image.bytes instanceof ArrayBuffer) ||
            image.bytes.byteLength !== image.size
          )
            throw new Error('AI draft attachment is invalid');
          await files.put(image.bytes, image.cacheKey);
        }
        const retained = new Set(next.images.map(image => image.cacheKey));
        for (const image of previous.images) {
          if (!retained.has(image.cacheKey)) await files.delete(image.cacheKey);
        }
      }
      await drafts.put(next, key);
      return next;
    });
  }

  override dispose() {
    this.controller.abort();
    this.database?.then(database => database.close()).catch(() => {});
    super.dispose();
  }
}
