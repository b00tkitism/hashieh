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
import {
  AIPendingConflictError,
  AIPendingExpiredError,
  type AIPendingFailure,
  AIPendingFullError,
  AIPendingSourceError,
  pendingFailure,
} from './ai-pending-errors';
import {
  type AIPendingDelivery,
  type AIPendingEntry,
  AIPendingMemory,
} from './ai-pending-memory';
import { assertQuestionStep, questionStage } from './ai-question-state';

export {
  AIPendingCapacityError,
  AIPendingConflictError,
  AIPendingExpiredError,
  type AIPendingFailure,
  AIPendingFullError,
  AIPendingSourceError,
} from './ai-pending-errors';
export { AI_PENDING_MEMORY_LIMITS } from './ai-pending-memory';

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
  saveMilliseconds: 30_000,
});

type StoredImage = {
  name: string;
  type: string;
  lastModified: number;
  bytes: ArrayBuffer;
};

type PayloadText = Omit<AIDraftState, 'images' | 'sources'>;

type StoredPayload = PayloadText & {
  images: StoredImage[];
};

type RetainedEntry = AIPendingEntry<PayloadText, StoredPayload>;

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
  /**
   * Set before the server is asked to answer. An uncertain request without it
   * cannot have reached the chat.
   */
  delivery?: AIPendingDelivery;
  /** Stored while its selection was prepared, so only the text is certain. */
  isPartial?: boolean;
};

/** What a copy in memory says about the record that it becomes. */
type PendingChange = AIPendingIdentity &
  Pick<RetainedEntry, 'attempt' | 'delivery' | 'isAmended' | 'isPartial'>;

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
  delivery?: AIPendingDelivery;
  isPartial?: boolean;
  /** False while this tab holds the only known copy. */
  saved: boolean;
  saving?: boolean;
  failure?: AIPendingFailure;
};

export type AIPendingClaim = {
  readonly id: string;
  readonly revision: number;
  readonly attempt: string;
};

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

function copyDelivery({ sessionId, messageId }: AIPendingDelivery) {
  identifier(sessionId);
  identifier(messageId);
  return { sessionId, messageId };
}

function isDelivery(
  left: AIPendingDelivery | undefined,
  right: AIPendingDelivery
) {
  return (
    left?.sessionId === right.sessionId && left.messageId === right.messageId
  );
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
      record.attempt !== undefined ||
      record.delivery !== undefined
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
    if (record.status === 'uncertain') {
      identifier(record.attempt);
      if (record.delivery !== undefined) copyDelivery(record.delivery);
    } else if (record.attempt !== undefined || record.delivery !== undefined)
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
    delivery: record.delivery,
    isPartial: record.isPartial,
    saved: true,
  };
}

function retainedSummary(entry: RetainedEntry): AIPendingSummary {
  return {
    id: entry.id,
    revision: entry.revision,
    createdAt: entry.createdAt,
    status: entry.attempt ? 'uncertain' : 'pending',
    input: entry.text.input,
    images: (entry.payload?.images ?? entry.images).length,
    documents: entry.text.docs?.length ?? 0,
    attachments: entry.text.attachments?.length ?? 0,
    delivery: entry.delivery,
    isPartial: entry.isPartial,
    saved: false,
    saving: !!entry.saving,
    failure: entry.failure,
  };
}

function readablePayload(
  text: PayloadText,
  images: StoredImage[] | File[]
): AIDraftState {
  return {
    ...emptyDraftContext(),
    ...copyDraftContext(text),
    input: text.input,
    quote: text.quote,
    markdown: text.markdown,
    images: images.map(image =>
      // File also has a `bytes` method in current browsers.
      'arrayBuffer' in image
        ? image
        : new File([image.bytes], image.name, {
            type: image.type,
            lastModified: image.lastModified,
          })
    ),
  };
}

function workspaceKey(owner: AIPendingOwner) {
  return ownerKey({ ...owner, docId: undefined });
}

function assertIdentity({ id, createdAt }: AIPendingIdentity) {
  identifier(id);
  if (
    !Number.isSafeInteger(createdAt) ||
    createdAt < 0 ||
    createdAt > Date.now()
  ) {
    throw new Error('Invalid pending AI request creation time');
  }
}

/** Copies everything that can change after this call. File contents cannot. */
function detach(input: AIDraftState) {
  const text: PayloadText = {
    ...emptyDraftContext(),
    ...copyDraftContext(input),
    input: input.input,
    quote: input.quote,
    markdown: input.markdown,
  };
  // Composer selections stay in the draft. Refuse them rather than lose them.
  if (input.sources?.length)
    throw new Error('Pending AI requests cannot carry selected sources');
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
  const bytes =
    payloadBytes({ ...text, images: [] }) +
    images.reduce((total, image) => total + image.size, 0);
  return { text, images, bytes };
}

async function storePayload(
  text: PayloadText,
  images: readonly File[],
  signal: AbortSignal
): Promise<StoredPayload> {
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

/** Copies in memory use revisions up to 0. Saving one creates revision 1. */
function savedRevision(revision: number) {
  return Math.max(1, revision);
}

/** A claim taken in memory may be saved while it is sent. Its attempt decides. */
function claimRevision(claim: AIPendingClaim) {
  return claim.revision > 0 ? claim.revision : undefined;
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

/** Throws if a request with this size, new or changed, does not fit. */
async function assertRoom(
  transaction: PendingTransaction,
  owner: string,
  bytes: number,
  id: string
) {
  const others = (await readRecords(transaction, owner)).filter(
    record => record.status !== 'acknowledged' && record.id !== id
  );
  if (
    others.length >= AI_PENDING_LIMITS.requests ||
    others.reduce((total, record) => total + record.bytes, bytes) >
      AI_PENDING_LIMITS.bytes
  )
    throw new AIPendingFullError();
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
  private readonly memory: AIPendingMemory<PayloadText, StoredPayload>;

  constructor(
    private readonly databaseName = 'affine-ai-pending-requests',
    onUnsavedChange?: (unsaved: boolean) => void
  ) {
    super();
    this.memory = new AIPendingMemory(onUnsavedChange);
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
    assertIdentity(identity);
    const { text, images } = detach(input);
    const payload = await storePayload(text, images, lifetime);
    return this.write(ownerId, identity, payload, lifetime);
  }

  /**
   * Keeps a detached copy in this tab, then saves it. A synchronous throw means
   * nothing was kept. After that the copy is only released once it is saved,
   * acknowledged or explicitly discarded, whatever happens to the save.
   */
  retain(
    owner: AIPendingOwner,
    identity: AIPendingIdentity,
    input: AIDraftState,
    signal: AbortSignal,
    isPartial = false
  ): Promise<void> {
    AbortSignal.any([signal, this.controller.signal]).throwIfAborted();
    const ownerId = ownerKey(owner);
    assertIdentity(identity);
    if (this.memory.isSettled(ownerId, identity.id)) return Promise.resolve();
    const existing = this.memory.get(ownerId, identity.id);
    if (existing) {
      if (existing.createdAt !== identity.createdAt)
        throw new AIPendingConflictError();
      return this.persist(existing, signal);
    }
    const entry: RetainedEntry = {
      ...detach(input),
      owner: ownerId,
      workspace: workspaceKey(owner),
      id: identity.id,
      createdAt: identity.createdAt,
      revision: 0,
      edition: 0,
      isPartial,
    };
    this.memory.add(entry);
    return this.persist(entry, signal);
  }

  /**
   * Gives a question that was retained as partial its whole content. A
   * synchronous throw means that it stays partial.
   */
  amend(
    owner: AIPendingOwner,
    identity: AIPendingIdentity,
    input: AIDraftState,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted();
    const ownerId = ownerKey(owner);
    assertIdentity(identity);
    const { id, createdAt } = identity;
    if (this.memory.isSettled(ownerId, id)) return Promise.resolve();
    const content = detach(input);
    let entry = this.memory.get(ownerId, id);
    if (entry) {
      assertQuestionStep(entry, 'amend');
      this.memory.replace(entry, content);
    } else {
      entry = {
        ...content,
        owner: ownerId,
        workspace: workspaceKey(owner),
        id,
        createdAt,
        revision: 0,
        edition: 0,
      };
      this.memory.add(entry);
    }
    entry.isAmended = true;
    entry.isPartial = false;
    const amended = entry;
    return this.persist(entry, signal).catch(error => {
      // Another tab sends the stored one already, so that is what counts.
      if (error instanceof AIPendingConflictError) {
        this.memory.delete(amended);
        this.notify(false);
      }
      throw error;
    });
  }

  /** Saves a retained request again under its original identity and owner. */
  async save(owner: AIPendingOwner, id: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const entry = this.memory.get(ownerKey(owner), id);
    if (entry) await this.persist(entry, signal);
  }

  retained(owner: AIPendingOwner): AIPendingSummary[] {
    return this.memory.list(ownerKey(owner)).map(retainedSummary);
  }

  retainedElsewhere(owner: AIPendingOwner) {
    return this.memory.countElsewhere(ownerKey(owner), workspaceKey(owner));
  }

  private persist(entry: RetainedEntry, signal: AbortSignal): Promise<void> {
    if (entry.saving) return entry.saving;
    const lifetime = AbortSignal.any([
      signal,
      this.controller.signal,
      AbortSignal.timeout(AI_PENDING_LIMITS.saveMilliseconds),
    ]);
    entry.failure = undefined;
    const { edition } = entry;
    const saving = this.persistEntry(entry, lifetime).then(
      () => {
        entry.saving = undefined;
        if (entry.edition !== edition) return this.persist(entry, signal);
        this.memory.delete(entry);
        this.notify(false);
        return;
      },
      error => {
        entry.saving = undefined;
        entry.failure = pendingFailure(error);
        this.notify(false);
        throw error;
      }
    );
    entry.saving = saving;
    this.notify(false);
    return saving;
  }

  private async persistEntry(entry: RetainedEntry, lifetime: AbortSignal) {
    const { edition } = entry;
    let { payload } = entry;
    if (!payload) {
      try {
        payload = await storePayload(entry.text, entry.images, lifetime);
      } catch (error) {
        lifetime.throwIfAborted();
        throw new AIPendingSourceError(error);
      }
      if (entry.edition === edition) {
        entry.payload = payload;
        entry.images = [];
      }
    }
    await this.write(entry.owner, entry, payload, lifetime);
  }

  private write(
    ownerId: string,
    { id, createdAt, attempt, delivery, isAmended, isPartial }: PendingChange,
    payload: StoredPayload,
    signal: AbortSignal
  ) {
    const key = recordKey(ownerId, id);
    const bytes = payloadBytes(payload);
    return this.run(signal, 'readwrite', async transaction => {
      const store = transaction.objectStore('requests');
      const old = await store.get(key);
      if (old) {
        validate(old, ownerId, id);
        const isReplaced = isAmended && questionStage(old) === 'stored';
        if (
          old.createdAt !== createdAt ||
          (old.status !== 'acknowledged' &&
            !isReplaced &&
            (!old.payload || !samePayload(old.payload, payload)))
        )
          throw new AIPendingConflictError();
        if (isReplaced) {
          await assertRoom(transaction, ownerId, bytes, id);
          Object.assign(old, { payload, bytes, isPartial: false });
          // The same revision, because nobody else had it before.
          if (!attempt) await store.put(old, key);
        }
        // An earlier save may have committed before this copy was sent.
        if (
          attempt &&
          old.status !== 'acknowledged' &&
          (old.attempt !== attempt || delivery)
        ) {
          // Another tab can take over a copy that has not been handed over.
          if (
            old.delivery
              ? !delivery || !isDelivery(old.delivery, delivery)
              : old.attempt && old.attempt !== attempt
          )
            throw new AIPendingConflictError();
          await store.put(
            {
              ...old,
              status: 'uncertain',
              attempt,
              ...(delivery ? { delivery } : {}),
              revision: old.revision + 1,
            },
            key
          );
        }
        return false;
      }
      if (createdAt <= (await receiptFloor(transaction, ownerId)))
        throw new AIPendingExpiredError();
      await assertRoom(transaction, ownerId, bytes, id);
      await store.add(
        {
          version: 1,
          owner: ownerId,
          id,
          revision: 1,
          createdAt,
          status: attempt ? 'uncertain' : 'pending',
          bytes,
          payload,
          ...(attempt ? { attempt } : {}),
          ...(delivery ? { delivery } : {}),
          ...(isPartial ? { isPartial } : {}),
        },
        key
      );
      return true;
    });
  }

  /** Lists saved requests. `retained` lists the copies held only in memory. */
  list(owner: AIPendingOwner, signal: AbortSignal) {
    const ownerId = ownerKey(owner);
    return this.run(signal, 'readonly', async transaction => {
      const records = await readRecords(transaction, ownerId);
      this.reconcileSaved(ownerId, records);
      return records
        .filter(
          record =>
            record.status !== 'acknowledged' &&
            !this.memory.isSettled(ownerId, record.id)
        )
        .sort(
          (left, right) =>
            left.createdAt - right.createdAt || left.id.localeCompare(right.id)
        )
        .map(summary);
    });
  }

  /** A cancelled save can still have committed. Prefer the durable record. */
  private reconcileSaved(owner: string, records: readonly PendingRecord[]) {
    for (const record of records) {
      if (
        record.status !== 'acknowledged' &&
        this.memory.isSettled(owner, record.id)
      )
        this.writeReceipt(record);
    }
    for (const entry of this.memory.list(owner)) {
      if (
        entry.saving ||
        entry.attempt ||
        entry.isAmended ||
        entry.failure !== 'storage'
      )
        continue;
      if (
        records.some(
          record =>
            record.id === entry.id && record.createdAt === entry.createdAt
        )
      )
        this.memory.delete(entry);
    }
  }

  async read(owner: AIPendingOwner, id: string, signal: AbortSignal) {
    const ownerId = ownerKey(owner);
    const entry = this.memory.get(ownerId, id);
    if (entry) {
      signal.throwIfAborted();
      return {
        ...retainedSummary(entry),
        payload: readablePayload(
          entry.text,
          entry.payload?.images ?? entry.images
        ),
      };
    }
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
        payload: readablePayload(payload, payload.images),
      };
    });
  }

  /**
   * Starts sending a request. This also takes over an interrupted attempt that
   * was never handed over: its owner can no longer hand it over.
   */
  async claim(
    owner: AIPendingOwner,
    id: string,
    revision: number,
    signal: AbortSignal
  ): Promise<AIPendingClaim> {
    const entry = this.memory.get(ownerKey(owner), id);
    if (entry) {
      const { attempt: previous } = entry;
      assertQuestionStep(entry, 'claim');
      if (entry.revision !== revision) throw new AIPendingConflictError();
      const failure = await this.persist(entry, signal).then(
        () => undefined,
        pendingFailure
      );
      signal.throwIfAborted();
      if (failure) {
        if (
          !this.memory.has(entry) ||
          entry.attempt !== previous ||
          entry.delivery ||
          entry.saving ||
          entry.revision !== revision ||
          // Neither copy can be sent safely, or an image is missing.
          !['storage', 'full'].includes(failure)
        )
          throw new AIPendingConflictError();
        entry.attempt = crypto.randomUUID();
        entry.revision--;
        this.notify(false);
        return { id, revision: entry.revision, attempt: entry.attempt };
      }
    }
    return this.change(owner, id, savedRevision(revision), signal, record => {
      assertQuestionStep(record, 'claim');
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

  /** The claimed copy in memory, or undefined when the claim is saved. */
  private claimedEntry(owner: AIPendingOwner, claim: AIPendingClaim) {
    const entry = this.memory.get(ownerKey(owner), claim.id);
    if (!entry) return;
    if (entry.attempt !== claim.attempt || entry.revision !== claim.revision)
      throw new AIPendingConflictError();
    return entry;
  }

  /** Waits for a save in progress, which would not include a later change. */
  private async settledEntry(
    find: () => RetainedEntry | undefined,
    signal: AbortSignal
  ) {
    let entry = find();
    while (entry?.saving) {
      await entry.saving.catch(() => {});
      signal.throwIfAborted();
      entry = find();
    }
    return entry;
  }

  /**
   * Records the server's message before the server is asked to answer. Once
   * this succeeds the request may have reached the chat until `settle` decides.
   */
  async handOver(
    owner: AIPendingOwner,
    claim: AIPendingClaim,
    message: AIPendingDelivery,
    signal: AbortSignal
  ): Promise<AIPendingClaim> {
    signal.throwIfAborted();
    const delivery = copyDelivery(message);
    const entry = await this.settledEntry(
      () => this.claimedEntry(owner, claim),
      signal
    );
    if (entry) {
      assertQuestionStep(entry, 'handOver');
      if (entry.delivery && !isDelivery(entry.delivery, delivery))
        throw new AIPendingConflictError();
      entry.delivery = delivery;
      this.notify(false);
      return claim;
    }
    const { revision } = await this.change(
      owner,
      claim.id,
      claimRevision(claim),
      signal,
      record => {
        assertQuestionStep(record, 'handOver');
        if (
          record.attempt !== claim.attempt ||
          (record.delivery && !isDelivery(record.delivery, delivery))
        )
          throw new AIPendingConflictError();
        return { ...record, delivery, revision: record.revision + 1 };
      }
    );
    return { ...claim, revision };
  }

  /** Applies the server's decision about a request that was handed over. */
  async settle(
    owner: AIPendingOwner,
    id: string,
    delivery: AIPendingDelivery,
    outcome: 'accepted' | 'withdrawn',
    signal: AbortSignal
  ) {
    signal.throwIfAborted();
    const step = outcome === 'accepted' ? 'accept' : 'withdraw';
    const entry = await this.settledEntry(
      () => this.memory.get(ownerKey(owner), id),
      signal
    );
    if (entry) {
      assertQuestionStep(entry, step);
      if (!isDelivery(entry.delivery, delivery))
        throw new AIPendingConflictError();
      if (outcome === 'accepted') return this.forget(entry);
      entry.attempt = undefined;
      entry.delivery = undefined;
      entry.revision--;
      this.notify(false);
      return;
    }
    await this.change(owner, id, undefined, signal, record => {
      assertQuestionStep(record, step);
      if (!isDelivery(record.delivery, delivery))
        throw new AIPendingConflictError();
      return outcome === 'accepted'
        ? this.receipt(record)
        : {
            ...record,
            status: 'pending',
            attempt: undefined,
            delivery: undefined,
            revision: record.revision + 1,
          };
    });
  }

  /**
   * Drops a copy held in memory. An earlier save whose result was lost may have
   * left a saved copy, and the original event may still be delivered again, so
   * a receipt is written when storage allows it. Callers never wait for that.
   */
  private forget(entry: RetainedEntry) {
    this.memory.settle(entry);
    this.notify(false);
    this.writeReceipt(entry, entry.saving);
  }

  private writeReceipt(
    { owner, id, createdAt }: AIPendingIdentity & { owner: string },
    saving?: Promise<void>
  ) {
    const write = async () => {
      await saving?.catch(() => {});
      await this.run(
        AbortSignal.timeout(AI_PENDING_LIMITS.saveMilliseconds),
        'readwrite',
        async transaction => {
          const store = transaction.objectStore('requests');
          const key = recordKey(owner, id);
          const record = await store.get(key);
          if (record) {
            validate(record, owner, id);
            if (
              record.status !== 'acknowledged' &&
              record.createdAt === createdAt
            )
              await store.put(this.receipt(record), key);
          } else if (createdAt > (await receiptFloor(transaction, owner))) {
            await store.add(
              this.receipt({ owner, id, createdAt, revision: 0 }),
              key
            );
          }
        }
      );
    };
    // `isSettled` covers this tab, and listing the inbox writes it again.
    write().catch(() => {});
  }

  async acknowledge(
    owner: AIPendingOwner,
    claim: AIPendingClaim,
    signal: AbortSignal
  ) {
    signal.throwIfAborted();
    const entry = this.claimedEntry(owner, claim);
    if (entry) {
      assertQuestionStep(entry, 'acknowledge');
      return this.forget(entry);
    }
    return this.change(
      owner,
      claim.id,
      claimRevision(claim),
      signal,
      record => {
        assertQuestionStep(record, 'acknowledge');
        if (record.attempt !== claim.attempt)
          throw new AIPendingConflictError();
        return this.receipt(record);
      }
    ).then(() => undefined);
  }

  async releaseUnsent(
    owner: AIPendingOwner,
    claim: AIPendingClaim,
    signal: AbortSignal
  ) {
    signal.throwIfAborted();
    const entry = this.claimedEntry(owner, claim);
    if (entry) {
      assertQuestionStep(entry, 'release');
      entry.attempt = undefined;
      entry.revision--;
      this.notify(false);
      return;
    }
    return this.change(
      owner,
      claim.id,
      claimRevision(claim),
      signal,
      record => {
        assertQuestionStep(record, 'release');
        if (record.attempt !== claim.attempt)
          throw new AIPendingConflictError();
        return {
          ...record,
          status: 'pending',
          attempt: undefined,
          revision: record.revision + 1,
        };
      }
    ).then(() => undefined);
  }

  async discard(
    owner: AIPendingOwner,
    id: string,
    revision: number,
    signal: AbortSignal
  ) {
    signal.throwIfAborted();
    const entry = this.memory.get(ownerKey(owner), id);
    if (entry) {
      if (entry.revision !== revision) throw new AIPendingConflictError();
      return this.forget(entry);
    }
    return this.change(owner, id, savedRevision(revision), signal, record => {
      assertQuestionStep(record, 'discard');
      return this.receipt(record);
    }).then(() => undefined);
  }

  private receipt(
    record: Pick<PendingRecord, 'owner' | 'id' | 'createdAt' | 'revision'>
  ): PendingRecord {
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
    revision: number | undefined,
    signal: AbortSignal,
    update: (record: PendingRecord) => PendingRecord
  ) {
    const ownerId = ownerKey(owner);
    const key = recordKey(ownerId, id);
    return this.run(signal, 'readwrite', async transaction => {
      const store = transaction.objectStore('requests');
      const record = await store.get(key);
      if (
        !record ||
        validate(record, ownerId, id).revision !== (revision ?? record.revision)
      )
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
    this.memory.clear();
    this.channel?.close();
    this.listeners.clear();
    this.database?.then(database => database.close()).catch(() => {});
    super.dispose();
  }
}
