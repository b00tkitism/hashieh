import { Service } from '@toeverything/infra';
import {
  type DBSchema,
  type IDBPDatabase,
  type IDBPTransaction,
  openDB,
} from 'idb';

import type { AIDraftState } from './ai-draft';
import { withDraftAbort } from './ai-draft-async';
import { copyDraftContext, emptyDraftContext } from './ai-draft-context';

export interface AIPendingOwner {
  readonly serverId: string;
  readonly baseUrl: string;
  readonly accountId: string | null;
  readonly workspaceId: string;
  readonly docId?: string;
}

export interface AIPendingIdentity {
  readonly id: string;
  readonly createdAt: number;
}

export const AI_PENDING_LIMITS = Object.freeze({
  requests: 16,
  bytes: 64 * 1024 * 1024,
  imageBytes: 32 * 1024 * 1024,
  images: 64,
  receipts: 256,
});

type StoredImage = {
  name: string;
  type: string;
  lastModified: number;
  bytes: ArrayBuffer;
};

type StoredPayload = Omit<AIDraftState, 'images'> & {
  images: StoredImage[];
};

type PendingRecord = {
  version: 1;
  owner: string;
  id: string;
  revision: number;
  createdAt: number;
  status: 'pending' | 'uncertain' | 'acknowledged';
  bytes: number;
  payload?: StoredPayload;
  attempt?: string;
};

interface PendingDatabase extends DBSchema {
  requests: {
    key: string;
    value: PendingRecord;
    indexes: { owner: string };
  };
  owners: {
    key: string;
    value: { receiptFloor: number };
  };
}

type PendingTransaction<
  Mode extends 'readonly' | 'readwrite' = 'readonly' | 'readwrite',
> = IDBPTransaction<PendingDatabase, ['requests', 'owners'], Mode>;

export type AIPendingSummary = Pick<
  PendingRecord,
  'id' | 'revision' | 'createdAt'
> & {
  status: 'pending' | 'uncertain';
  input: string;
  images: number;
  documents: number;
  attachments: number;
};

export type AIPendingClaim = {
  readonly id: string;
  readonly revision: number;
  readonly attempt: string;
};

export class AIPendingConflictError extends Error {
  constructor() {
    super('The pending AI request changed in another view');
    this.name = 'AIPendingConflictError';
  }
}

export class AIPendingExpiredError extends Error {
  constructor() {
    super('This AI request predates retained delivery receipts');
    this.name = 'AIPendingExpiredError';
  }
}

function identifier(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value.length || value.length > 4096) {
    throw new Error('Invalid pending AI request identity');
  }
}

function isNonnegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function ownerKey(owner: AIPendingOwner) {
  for (const value of [owner.serverId, owner.baseUrl, owner.workspaceId]) {
    identifier(value);
  }
  if (owner.accountId !== null) identifier(owner.accountId);
  if (owner.docId !== undefined) identifier(owner.docId);
  return JSON.stringify([
    owner.baseUrl,
    owner.serverId,
    owner.accountId,
    owner.workspaceId,
    owner.docId ?? null,
  ]);
}

function recordKey(owner: string, id: string) {
  identifier(id);
  return JSON.stringify([owner, id]);
}

function payloadBytes(payload: StoredPayload) {
  for (const field of ['input', 'quote', 'markdown'] as const) {
    if (typeof payload[field] !== 'string') {
      throw new Error('Invalid pending AI request text');
    }
  }
  copyDraftContext(payload);
  if (
    !Array.isArray(payload.images) ||
    payload.images.length > AI_PENDING_LIMITS.images
  ) {
    throw new Error('Invalid pending AI request images');
  }
  let imageBytes = 0;
  for (const image of payload.images) {
    if (
      !image ||
      typeof image.name !== 'string' ||
      image.name.length > 1024 ||
      typeof image.type !== 'string' ||
      image.type.length > 128 ||
      (image.type !== '' && !/^image\/[a-z0-9.+-]+$/i.test(image.type)) ||
      !Number.isSafeInteger(image.lastModified) ||
      image.lastModified < 0 ||
      !(image.bytes instanceof ArrayBuffer)
    ) {
      throw new Error('Invalid pending AI request image');
    }
    imageBytes += image.bytes.byteLength;
  }
  if (imageBytes > AI_PENDING_LIMITS.imageBytes) {
    throw new Error('Pending AI request images exceed the supported limit');
  }
  const metadata = {
    ...payload,
    images: payload.images.map(({ bytes: _bytes, ...image }) => image),
  };
  return (
    imageBytes + new TextEncoder().encode(JSON.stringify(metadata)).byteLength
  );
}

function validate(record: PendingRecord, owner: string, id = record?.id) {
  if (
    !record ||
    record.version !== 1 ||
    record.owner !== owner ||
    record.id !== id ||
    !Number.isSafeInteger(record.revision) ||
    record.revision < 1 ||
    !Number.isSafeInteger(record.createdAt) ||
    record.createdAt < 0 ||
    !['pending', 'uncertain', 'acknowledged'].includes(record.status)
  ) {
    throw new Error('Invalid stored pending AI request');
  }
  identifier(record.id);
  if (record.status === 'acknowledged') {
    if (
      record.payload !== undefined ||
      record.bytes !== 0 ||
      record.attempt !== undefined
    ) {
      throw new Error('Invalid pending AI request receipt');
    }
  } else {
    if (
      !record.payload ||
      payloadBytes(record.payload) !== record.bytes ||
      record.bytes > AI_PENDING_LIMITS.bytes
    ) {
      throw new Error('Invalid stored pending AI request payload');
    }
    if (record.status === 'uncertain') identifier(record.attempt);
    else if (record.attempt !== undefined)
      throw new Error('Invalid pending AI request attempt');
  }
  return record;
}

function summary(record: PendingRecord): AIPendingSummary {
  if (record.status === 'acknowledged' || !record.payload)
    throw new AIPendingConflictError();
  return {
    id: record.id,
    revision: record.revision,
    createdAt: record.createdAt,
    status: record.status,
    input: record.payload.input,
    images: record.payload.images.length,
    documents: record.payload.docs?.length ?? 0,
    attachments: record.payload.attachments?.length ?? 0,
  };
}

async function storePayload(
  input: AIDraftState,
  signal: AbortSignal
): Promise<StoredPayload> {
  signal.throwIfAborted();
  const text = {
    ...emptyDraftContext(),
    ...copyDraftContext(input),
    input: input.input,
    quote: input.quote,
    markdown: input.markdown,
  };
  if (!Array.isArray(input.images))
    throw new Error('Invalid pending AI request images');
  const images = [...input.images];
  for (const image of images) {
    if (
      !image ||
      typeof image.arrayBuffer !== 'function' ||
      !isNonnegativeInteger(image.size)
    ) {
      throw new Error('Invalid pending AI request image');
    }
  }
  if (
    images.length > AI_PENDING_LIMITS.images ||
    images.reduce((total, image) => total + image.size, 0) >
      AI_PENDING_LIMITS.imageBytes
  ) {
    throw new Error('Pending AI request images exceed the supported limit');
  }
  const payload = {
    ...text,
    images: await Promise.all(
      images.map(async image => {
        const { name, type, lastModified, size } = image;
        const bytes = await withDraftAbort(image.arrayBuffer(), signal);
        if (bytes.byteLength !== size)
          throw new Error('Invalid pending AI request image size');
        return { name, type, lastModified, bytes };
      })
    ),
  };
  payloadBytes(payload);
  return payload;
}

function samePayload(left: StoredPayload, right: StoredPayload) {
  if (JSON.stringify(left) !== JSON.stringify(right)) return false;
  return left.images.every((image, index) => {
    const bytes = new Uint8Array(image.bytes);
    const other = new Uint8Array(right.images[index].bytes);
    return (
      bytes.length === other.length &&
      bytes.every((value, offset) => value === other[offset])
    );
  });
}

async function readRecords(transaction: PendingTransaction, owner: string) {
  const records: PendingRecord[] = [];
  let cursor = await transaction
    .objectStore('requests')
    .index('owner')
    .openCursor(owner);
  while (cursor) {
    const record = validate(cursor.value, owner);
    if (cursor.primaryKey !== recordKey(owner, record.id)) {
      throw new Error('Invalid stored pending AI request key');
    }
    records.push(record);
    cursor = await cursor.continue();
  }
  return records;
}

async function receiptFloor(transaction: PendingTransaction, owner: string) {
  const record = await transaction.objectStore('owners').get(owner);
  if (record === undefined) return -1;
  if (
    !record ||
    !Number.isSafeInteger(record.receiptFloor) ||
    record.receiptFloor < 0
  ) {
    throw new Error('Invalid pending AI request receipt history');
  }
  return record.receiptFloor;
}

export class AIPendingStorage extends Service {
  private database?: Promise<IDBPDatabase<PendingDatabase>>;
  private readonly controller = new AbortController();
  private readonly listeners = new Set<() => void>();
  private channel?: BroadcastChannel;

  constructor(private readonly databaseName = 'affine-ai-pending-requests') {
    super();
  }

  watch(callback: () => void) {
    if (this.controller.signal.aborted) return () => {};
    this.connectChannel();
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  }

  private connectChannel() {
    if (!this.channel && typeof BroadcastChannel !== 'undefined') {
      try {
        this.channel = new BroadcastChannel(`${this.databaseName}:changes`);
        this.channel.onmessage = event => {
          if (event.data === 1) this.notify(false);
        };
      } catch {}
    }
  }

  private notify(broadcast = true) {
    if (this.controller.signal.aborted) return;
    if (broadcast) {
      this.connectChannel();
      try {
        this.channel?.postMessage(1);
      } catch {}
    }
    const listeners = [...this.listeners];
    for (const listener of listeners) {
      if (this.controller.signal.aborted) return;
      if (!this.listeners.has(listener)) continue;
      try {
        listener();
      } catch {}
    }
  }

  private async run<Value, Mode extends 'readonly' | 'readwrite'>(
    signal: AbortSignal,
    mode: Mode,
    operation: (transaction: PendingTransaction<Mode>) => Promise<Value>
  ) {
    const lifetime = AbortSignal.any([signal, this.controller.signal]);
    lifetime.throwIfAborted();
    const opening: Promise<IDBPDatabase<PendingDatabase>> = (this.database ??=
      openDB<PendingDatabase>(this.databaseName, 1, {
        upgrade: database => {
          database.createObjectStore('requests').createIndex('owner', 'owner');
          database.createObjectStore('owners');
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
    const transaction = database.transaction(['requests', 'owners'], mode);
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
      if (mode === 'readwrite') this.notify();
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

  async enqueue(
    owner: AIPendingOwner,
    identity: AIPendingIdentity,
    input: AIDraftState,
    signal: AbortSignal
  ) {
    const lifetime = AbortSignal.any([signal, this.controller.signal]);
    lifetime.throwIfAborted();
    const ownerId = ownerKey(owner);
    const { id, createdAt } = identity;
    if (
      !Number.isSafeInteger(createdAt) ||
      createdAt < 0 ||
      createdAt > Date.now()
    ) {
      throw new Error('Invalid pending AI request creation time');
    }
    const key = recordKey(ownerId, id);
    const payload = await storePayload(input, lifetime);
    const bytes = payloadBytes(payload);
    return this.run(lifetime, 'readwrite', async transaction => {
      const store = transaction.objectStore('requests');
      const old = await store.get(key);
      if (old) {
        validate(old, ownerId, id);
        if (
          old.createdAt !== createdAt ||
          (old.status !== 'acknowledged' &&
            (!old.payload || !samePayload(old.payload, payload)))
        )
          throw new AIPendingConflictError();
        return false;
      }
      if (createdAt <= (await receiptFloor(transaction, ownerId)))
        throw new AIPendingExpiredError();
      const records = await readRecords(transaction, ownerId);
      const pending = records.filter(
        record => record.status !== 'acknowledged'
      );
      if (
        pending.length >= AI_PENDING_LIMITS.requests ||
        pending.reduce((total, record) => total + record.bytes, bytes) >
          AI_PENDING_LIMITS.bytes
      ) {
        throw new Error('The pending AI request inbox is full');
      }
      await store.add(
        {
          version: 1,
          owner: ownerId,
          id,
          revision: 1,
          createdAt,
          status: 'pending',
          bytes,
          payload,
        },
        key
      );
      return true;
    });
  }

  list(owner: AIPendingOwner, signal: AbortSignal) {
    const ownerId = ownerKey(owner);
    return this.run(signal, 'readonly', async transaction => {
      const records = await readRecords(transaction, ownerId);
      return records
        .filter(record => record.status !== 'acknowledged')
        .sort(
          (left, right) =>
            left.createdAt - right.createdAt || left.id.localeCompare(right.id)
        )
        .map(summary);
    });
  }

  read(owner: AIPendingOwner, id: string, signal: AbortSignal) {
    const ownerId = ownerKey(owner);
    return this.run(signal, 'readonly', async transaction => {
      const record = await transaction
        .objectStore('requests')
        .get(recordKey(ownerId, id));
      if (!record || validate(record, ownerId, id).status === 'acknowledged')
        return;
      const payload = record.payload;
      if (!payload)
        throw new Error('Invalid stored pending AI request payload');
      return {
        ...summary(record),
        payload: {
          ...emptyDraftContext(),
          ...copyDraftContext(payload),
          input: payload.input,
          quote: payload.quote,
          markdown: payload.markdown,
          images: payload.images.map(
            image =>
              new File([image.bytes], image.name, {
                type: image.type,
                lastModified: image.lastModified,
              })
          ),
        } satisfies AIDraftState,
      };
    });
  }

  claim(
    owner: AIPendingOwner,
    id: string,
    revision: number,
    signal: AbortSignal
  ): Promise<AIPendingClaim> {
    return this.change(owner, id, revision, signal, record => {
      if (record.status !== 'pending') throw new AIPendingConflictError();
      const attempt = crypto.randomUUID();
      return {
        ...record,
        status: 'uncertain',
        attempt,
        revision: record.revision + 1,
      };
    }).then(record => {
      if (!record.attempt) throw new AIPendingConflictError();
      return {
        id: record.id,
        revision: record.revision,
        attempt: record.attempt,
      };
    });
  }

  acknowledge(
    owner: AIPendingOwner,
    claim: AIPendingClaim,
    signal: AbortSignal
  ) {
    return this.change(owner, claim.id, claim.revision, signal, record => {
      if (record.status !== 'uncertain' || record.attempt !== claim.attempt)
        throw new AIPendingConflictError();
      return this.receipt(record);
    }).then(() => undefined);
  }

  releaseUnsent(
    owner: AIPendingOwner,
    claim: AIPendingClaim,
    signal: AbortSignal
  ) {
    return this.change(owner, claim.id, claim.revision, signal, record => {
      if (record.status !== 'uncertain' || record.attempt !== claim.attempt)
        throw new AIPendingConflictError();
      return {
        ...record,
        status: 'pending',
        attempt: undefined,
        revision: record.revision + 1,
      };
    }).then(() => undefined);
  }

  discard(
    owner: AIPendingOwner,
    id: string,
    revision: number,
    signal: AbortSignal
  ) {
    return this.change(owner, id, revision, signal, record => {
      if (record.status !== 'pending') throw new AIPendingConflictError();
      return this.receipt(record);
    }).then(() => undefined);
  }

  private receipt(record: PendingRecord): PendingRecord {
    return {
      version: 1,
      owner: record.owner,
      id: record.id,
      revision: record.revision + 1,
      createdAt: record.createdAt,
      status: 'acknowledged',
      bytes: 0,
    };
  }

  private change(
    owner: AIPendingOwner,
    id: string,
    revision: number,
    signal: AbortSignal,
    update: (record: PendingRecord) => PendingRecord
  ) {
    const ownerId = ownerKey(owner);
    const key = recordKey(ownerId, id);
    return this.run(signal, 'readwrite', async transaction => {
      const store = transaction.objectStore('requests');
      const record = await store.get(key);
      if (!record || validate(record, ownerId, id).revision !== revision)
        throw new AIPendingConflictError();
      const next = validate(update(record), ownerId, id);
      await store.put(next, key);
      if (next.status === 'acknowledged') {
        const receipts = (await readRecords(transaction, ownerId))
          .filter(record => record.status === 'acknowledged')
          .sort(
            (left, right) =>
              left.createdAt - right.createdAt ||
              left.id.localeCompare(right.id)
          );
        const expiredReceipts = receipts.slice(
          0,
          Math.max(0, receipts.length - AI_PENDING_LIMITS.receipts)
        );
        for (const expired of expiredReceipts) {
          await store.delete(recordKey(ownerId, expired.id));
        }
        if (expiredReceipts.length) {
          const previousFloor = await receiptFloor(transaction, ownerId);
          await transaction.objectStore('owners').put(
            {
              receiptFloor: Math.max(
                previousFloor,
                ...expiredReceipts.map(record => record.createdAt)
              ),
            },
            ownerId
          );
        }
      }
      return next;
    });
  }

  override dispose() {
    this.controller.abort();
    this.channel?.close();
    this.listeners.clear();
    this.database?.then(database => database.close()).catch(() => {});
    super.dispose();
  }
}
