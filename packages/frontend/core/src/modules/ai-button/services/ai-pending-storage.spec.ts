/**
 * @vitest-environment happy-dom
 */
import 'fake-indexeddb/auto';

import { Framework } from '@toeverything/infra';
import { deleteDB, openDB } from 'idb';
import { afterEach, expect, test, vi } from 'vitest';

import type { AIDraftState } from './ai-draft';
import { emptyDraftContext } from './ai-draft-context';
import {
  AI_PENDING_LIMITS,
  AIPendingConflictError,
  AIPendingExpiredError,
  type AIPendingIdentity,
  type AIPendingOwner,
  AIPendingStorage,
} from './ai-pending-storage';

const services = new Set<AIPendingStorage>();
const databases = new Set<string>();
const signal = () => new AbortController().signal;
const owner: AIPendingOwner = {
  serverId: 'server-a',
  baseUrl: 'https://a.example.invalid',
  accountId: 'account-a',
  workspaceId: 'workspace-a',
  docId: 'document-a',
};
const identity = (
  id: string = crypto.randomUUID(),
  createdAt = Date.now()
): AIPendingIdentity => ({ id, createdAt });
const payload = (input = 'pending request'): AIDraftState => ({
  ...emptyDraftContext(),
  input,
  quote: '',
  markdown: '',
  images: [],
});

function connection(databaseName = `ai-pending-test-${crypto.randomUUID()}`) {
  databases.add(databaseName);
  const framework = new Framework();
  framework.service(AIPendingStorage, () => new AIPendingStorage(databaseName));
  const storage = framework.provider().get(AIPendingStorage);
  services.add(storage);
  return { storage, databaseName };
}

async function rawRecords(databaseName: string) {
  const database = await openDB(databaseName);
  try {
    return await database.getAll('requests');
  } finally {
    database.close();
  }
}

async function alterRecord(databaseName: string, change: (record: any) => any) {
  const database = await openDB(databaseName);
  try {
    const transaction = database.transaction('requests', 'readwrite');
    const cursor = await transaction.store.openCursor();
    await cursor!.update(change(cursor!.value));
    await transaction.done;
  } finally {
    database.close();
  }
}

afterEach(async () => {
  for (const service of services) service.dispose();
  services.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all([...databases].map(name => deleteDB(name)));
  databases.clear();
});

test('complete request survives connection reopening and preserves exact source bytes', async () => {
  const { storage, databaseName } = connection();
  const request = identity();
  const source: AIDraftState = {
    input: '  فارسی\r\n日本語 👩🏽‍💻  ',
    quote: ' exact quote\n',
    markdown: '**original**',
    snapshot: '{"blocks":["source"]}',
    combinedElementsMarkdown: 'selected diagram',
    html: '<div>original</div>',
    docs: ['document-source'],
    attachments: [{ sourceId: 'file-source', name: 'source.pdf' }],
    images: [
      new File(['first'], 'same.png', { type: 'image/png', lastModified: 1 }),
      new File(['other'], 'same.png', { type: 'image/png', lastModified: 1 }),
    ],
  };
  const saving = storage.enqueue(owner, request, source, signal());
  source.docs!.push('later-document');
  source.attachments![0].name = 'later-name';
  source.images.length = 0;
  await expect(saving).resolves.toBe(true);
  storage.dispose();
  const reopened = connection(databaseName).storage;
  const restored = await reopened.read(owner, request.id, signal());
  expect(restored).toMatchObject({
    ...request,
    revision: 1,
    status: 'pending',
    images: 2,
    documents: 1,
    attachments: 1,
    payload: {
      input: source.input,
      quote: source.quote,
      markdown: source.markdown,
      snapshot: source.snapshot,
      combinedElementsMarkdown: source.combinedElementsMarkdown,
      html: source.html,
      docs: ['document-source'],
      attachments: [{ sourceId: 'file-source', name: 'source.pdf' }],
    },
  });
  expect(
    await Promise.all(restored!.payload.images.map(file => file.text()))
  ).toEqual(['first', 'other']);
  expect(
    restored!.payload.images.map(file => [
      file.name,
      file.type,
      file.lastModified,
    ])
  ).toEqual([
    ['same.png', 'image/png', 1],
    ['same.png', 'image/png', 1],
  ]);
  restored!.payload.docs!.push('mutated-read');
  restored!.payload.attachments![0].name = 'mutated-read';
  expect(
    (await reopened.read(owner, request.id, signal()))!.payload.docs
  ).toEqual(['document-source']);
  expect(
    (await reopened.read(owner, request.id, signal()))!.payload.attachments![0]
      .name
  ).toBe('source.pdf');
});

test.each([
  { serverId: 'server-b' },
  { baseUrl: 'https://b.example.invalid' },
  { accountId: 'account-b' },
  { accountId: null },
  { workspaceId: 'workspace-b' },
  { docId: 'document-b' },
  { docId: undefined },
])('requests are isolated by every owner coordinate: %j', async difference => {
  const { storage } = connection();
  const request = identity();
  const other = { ...owner, ...difference };
  await storage.enqueue(owner, request, payload('first owner'), signal());
  expect(await storage.list(other, signal())).toEqual([]);
  expect(await storage.read(other, request.id, signal())).toBeUndefined();
  await expect(
    storage.claim(other, request.id, 1, signal())
  ).rejects.toBeInstanceOf(AIPendingConflictError);
  await storage.enqueue(other, request, payload('other owner'), signal());
  expect((await storage.read(owner, request.id, signal()))!.input).toBe(
    'first owner'
  );
  expect((await storage.read(other, request.id, signal()))!.input).toBe(
    'other owner'
  );
});

test('repeated delivery is idempotent and changed content or creation time is rejected', async () => {
  const { storage } = connection();
  const request = identity('request', 1);
  const original = payload();
  original.images = [
    new File(['first'], 'same.png', { type: 'image/png', lastModified: 1 }),
  ];
  expect(await storage.enqueue(owner, request, original, signal())).toBe(true);
  expect(await storage.enqueue(owner, request, original, signal())).toBe(false);
  await expect(
    storage.enqueue(owner, request, payload('changed'), signal())
  ).rejects.toBeInstanceOf(AIPendingConflictError);
  await expect(
    storage.enqueue(owner, { ...request, createdAt: 2 }, original, signal())
  ).rejects.toBeInstanceOf(AIPendingConflictError);
  const changedImage = {
    ...original,
    images: [
      new File(['other'], 'same.png', { type: 'image/png', lastModified: 1 }),
    ],
  };
  await expect(
    storage.enqueue(owner, request, changedImage, signal())
  ).rejects.toBeInstanceOf(AIPendingConflictError);
  expect(await storage.list(owner, signal())).toHaveLength(1);
});

test('independent connections atomically claim once and retain uncertainty after restart', async () => {
  const { storage, databaseName } = connection();
  const other = connection(databaseName).storage;
  const request = identity();
  await storage.enqueue(owner, request, payload(), signal());
  const results = await Promise.allSettled([
    storage.claim(owner, request.id, 1, signal()),
    other.claim(owner, request.id, 1, signal()),
  ]);
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(
    1
  );
  expect(results.filter(result => result.status === 'rejected')).toHaveLength(
    1
  );
  storage.dispose();
  other.dispose();
  const reopened = connection(databaseName).storage;
  expect(await reopened.list(owner, signal())).toMatchObject([
    { id: request.id, revision: 2, status: 'uncertain' },
  ]);
  await expect(
    reopened.claim(owner, request.id, 2, signal())
  ).rejects.toBeInstanceOf(AIPendingConflictError);
  await expect(
    reopened.discard(owner, request.id, 2, signal())
  ).rejects.toBeInstanceOf(AIPendingConflictError);
  expect((await reopened.read(owner, request.id, signal()))!.input).toBe(
    'pending request'
  );
});

test('only the claimed revision and attempt can acknowledge or release an unsent request', async () => {
  const { storage, databaseName } = connection();
  const request = identity();
  await storage.enqueue(owner, request, payload(), signal());
  const claim = await storage.claim(owner, request.id, 1, signal());
  await expect(
    storage.acknowledge(owner, { ...claim, attempt: 'wrong' }, signal())
  ).rejects.toBeInstanceOf(AIPendingConflictError);
  await expect(
    storage.releaseUnsent(owner, { ...claim, revision: 1 }, signal())
  ).rejects.toBeInstanceOf(AIPendingConflictError);
  await storage.releaseUnsent(owner, claim, signal());
  expect(await storage.list(owner, signal())).toMatchObject([
    { revision: 3, status: 'pending' },
  ]);
  await expect(
    storage.acknowledge(owner, claim, signal())
  ).rejects.toBeInstanceOf(AIPendingConflictError);
  const second = await storage.claim(owner, request.id, 3, signal());
  expect(second.attempt).not.toBe(claim.attempt);
  await storage.acknowledge(owner, second, signal());
  expect(await storage.list(owner, signal())).toEqual([]);
  expect(await storage.read(owner, request.id, signal())).toBeUndefined();
  expect(await rawRecords(databaseName)).toEqual([
    {
      version: 1,
      owner: expect.any(String),
      ...request,
      revision: 5,
      status: 'acknowledged',
      bytes: 0,
    },
  ]);
  expect(await storage.enqueue(owner, request, payload(), signal())).toBe(
    false
  );
});

test('discard is revision-bound and prevents delayed delivery from restoring deleted content', async () => {
  const { storage } = connection();
  const request = identity();
  await storage.enqueue(owner, request, payload(), signal());
  await expect(
    storage.discard(owner, request.id, 2, signal())
  ).rejects.toBeInstanceOf(AIPendingConflictError);
  await storage.discard(owner, request.id, 1, signal());
  expect(await storage.enqueue(owner, request, payload(), signal())).toBe(
    false
  );
  expect(await storage.list(owner, signal())).toEqual([]);
});

test('receipt compaction retains a durable replay floor without losing older pending work', async () => {
  const { storage, databaseName } = connection();
  const oldest = identity('still-pending', 0);
  const first = identity('receipt-1', 1);
  await storage.enqueue(owner, oldest, payload('old pending'), signal());
  for (let index = 1; index <= AI_PENDING_LIMITS.receipts + 1; index++) {
    const request = identity(`receipt-${index}`, index);
    await storage.enqueue(owner, request, payload(), signal());
    await storage.discard(owner, request.id, 1, signal());
  }
  expect(
    (await rawRecords(databaseName)).filter(
      record => record.status === 'acknowledged'
    )
  ).toHaveLength(AI_PENDING_LIMITS.receipts);
  storage.dispose();
  const reopened = connection(databaseName).storage;
  await expect(
    reopened.enqueue(owner, first, payload(), signal())
  ).rejects.toBeInstanceOf(AIPendingExpiredError);
  await expect(
    reopened.enqueue(
      owner,
      identity('different-id-same-time', 1),
      payload(),
      signal()
    )
  ).rejects.toBeInstanceOf(AIPendingExpiredError);
  expect(
    await reopened.enqueue(owner, oldest, payload('old pending'), signal())
  ).toBe(false);
  const claim = await reopened.claim(owner, oldest.id, 1, signal());
  await reopened.releaseUnsent(owner, claim, signal());
  expect(await reopened.list(owner, signal())).toMatchObject([
    { id: oldest.id, status: 'pending', revision: 3 },
  ]);
  await expect(
    reopened.enqueue(
      owner,
      identity('newer', AI_PENDING_LIMITS.receipts + 2),
      payload(),
      signal()
    )
  ).resolves.toBe(true);
}, 30_000);

test('a full inbox refuses new work without deleting any retained request', async () => {
  const { storage } = connection();
  const requests = Array.from({ length: AI_PENDING_LIMITS.requests }, () =>
    identity()
  );
  await Promise.all(
    requests.map(request =>
      storage.enqueue(owner, request, payload(), signal())
    )
  );
  const before = await storage.list(owner, signal());
  await expect(
    storage.enqueue(owner, identity(), payload('overflow'), signal())
  ).rejects.toThrow('full');
  expect(await storage.list(owner, signal())).toEqual(before);
  await storage.discard(owner, requests[0].id, 1, signal());
  await expect(
    storage.enqueue(owner, identity(), payload('replacement'), signal())
  ).resolves.toBe(true);
});

test('UTF-8 aggregate size is bounded and a failed enqueue preserves existing data', async () => {
  const { storage } = connection();
  const source = payload('界'.repeat(8 * 1024 * 1024));
  await storage.enqueue(owner, identity(), source, signal());
  await storage.enqueue(owner, identity(), source, signal());
  await expect(
    storage.enqueue(owner, identity(), source, signal())
  ).rejects.toThrow('full');
  expect(await storage.list(owner, signal())).toHaveLength(2);
}, 30_000);

test.each([
  { input: 1 },
  { docs: [null] },
  { attachments: [{ sourceId: '', name: 'bad' }] },
  { images: null },
  { images: [null] },
  { images: [new File(['bad'], 'not-image.txt', { type: 'text/plain' })] },
  {
    images: Array.from(
      { length: AI_PENDING_LIMITS.images + 1 },
      () => new File([], 'empty.png')
    ),
  },
])('malformed payload cannot replace existing work: %j', async invalid => {
  const { storage } = connection();
  const request = identity();
  await storage.enqueue(owner, request, payload('preserved'), signal());
  await expect(
    storage.enqueue(
      owner,
      identity(),
      { ...payload(), ...invalid } as AIDraftState,
      signal()
    )
  ).rejects.toThrow();
  expect(await storage.list(owner, signal())).toMatchObject([
    { id: request.id, input: 'preserved' },
  ]);
});

test.each([
  { serverId: '' },
  { accountId: undefined },
  { workspaceId: '' },
  { docId: '' },
  { baseUrl: 'a'.repeat(4097) },
])(
  'invalid owner is rejected before opening persistence: %j',
  async invalid => {
    const { storage, databaseName } = connection();
    await expect(
      storage.enqueue(
        { ...owner, ...invalid } as AIPendingOwner,
        identity(),
        payload(),
        signal()
      )
    ).rejects.toThrow();
    expect(
      (await indexedDB.databases()).some(
        database => database.name === databaseName
      )
    ).toBe(false);
  }
);

test('invalid request identity and future or fractional timestamps are refused', async () => {
  const { storage } = connection();
  for (const request of [
    identity(''),
    identity('future', Date.now() + 60_000),
    identity('fraction', 1.5),
    identity('negative', -1),
  ]) {
    await expect(
      storage.enqueue(owner, request, payload(), signal())
    ).rejects.toThrow();
  }
  expect(await storage.list(owner, signal())).toEqual([]);
});

test.each(['abort', 'dispose'] as const)(
  'cancellation during image reading stops persistence: %s',
  async cancel => {
    const { storage, databaseName } = connection();
    const controller = new AbortController();
    const image = new File(['image'], 'image.png', { type: 'image/png' });
    vi.spyOn(image, 'arrayBuffer').mockReturnValue(new Promise(() => {}));
    const writing = storage.enqueue(
      owner,
      identity(),
      { ...payload(), images: [image] },
      controller.signal
    );
    if (cancel === 'abort') controller.abort();
    else storage.dispose();
    await expect(writing).rejects.toMatchObject({ name: 'AbortError' });
    expect(
      (await indexedDB.databases()).some(
        database => database.name === databaseName
      )
    ).toBe(false);
  }
);

test('a pre-aborted or disposed writer does not read attachment bytes', async () => {
  const { storage } = connection();
  const controller = new AbortController();
  controller.abort();
  const image = new File(['image'], 'image.png', { type: 'image/png' });
  const reading = vi.spyOn(image, 'arrayBuffer');
  await expect(
    storage.enqueue(
      owner,
      identity(),
      { ...payload(), images: [image] },
      controller.signal
    )
  ).rejects.toMatchObject({ name: 'AbortError' });
  storage.dispose();
  await expect(
    storage.enqueue(
      owner,
      identity(),
      { ...payload(), images: [image] },
      signal()
    )
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(reading).not.toHaveBeenCalled();
});

test('an aborted write transaction leaves no partial request', async () => {
  const { storage, databaseName } = connection();
  await storage.list(owner, signal());
  const controller = new AbortController();
  const original = IDBObjectStore.prototype.add;
  vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(
    function (this: IDBObjectStore, value, key) {
      const result = original.call(this, value, key);
      controller.abort();
      return result;
    }
  );
  await expect(
    storage.enqueue(owner, identity(), payload(), controller.signal)
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(await rawRecords(databaseName)).toEqual([]);
});

test.each([
  { version: 2 },
  { revision: 0 },
  { bytes: 0 },
  { status: 'other' },
  { status: 'uncertain', attempt: undefined },
  { status: 'acknowledged' },
])(
  'corrupted or newer records fail closed without rewriting them: %j',
  async invalid => {
    const { storage, databaseName } = connection();
    const request = identity();
    await storage.enqueue(owner, request, payload(), signal());
    await alterRecord(databaseName, record => ({ ...record, ...invalid }));
    const before = await rawRecords(databaseName);
    await expect(storage.list(owner, signal())).rejects.toThrow();
    await expect(storage.read(owner, request.id, signal())).rejects.toThrow();
    await expect(
      storage.enqueue(owner, identity(), payload(), signal())
    ).rejects.toThrow();
    expect(await rawRecords(databaseName)).toEqual(before);
  }
);

test('newer database versions are never silently recreated', async () => {
  const { storage, databaseName } = connection();
  const newer = await openDB(databaseName, 2, {
    upgrade: database => database.createObjectStore('future'),
  });
  await newer.put('future', 'preserved', 'value');
  newer.close();
  await expect(
    storage.enqueue(owner, identity(), payload(), signal())
  ).rejects.toMatchObject({ name: 'VersionError' });
  const database = await openDB(databaseName);
  expect(await database.get('future', 'value')).toBe('preserved');
  database.close();
});

test('a writer without subscriptions notifies another connection without sharing content', async () => {
  const channels = new Set<TestChannel>();
  const messages: unknown[] = [];
  class TestChannel {
    onmessage?: (event: { data: unknown }) => void;
    constructor(readonly name: string) {
      channels.add(this);
    }
    postMessage(data: unknown) {
      messages.push(data);
      for (const channel of channels) {
        if (channel !== this && channel.name === this.name)
          queueMicrotask(() => channel.onmessage?.({ data }));
      }
    }
    close() {
      channels.delete(this);
    }
  }
  vi.stubGlobal('BroadcastChannel', TestChannel);
  const { storage, databaseName } = connection();
  const reader = connection(databaseName).storage;
  const changed = vi.fn();
  const unsubscribe = reader.watch(changed);
  await storage.enqueue(owner, identity(), payload('private text'), signal());
  await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
  expect(messages).toEqual([1]);
  unsubscribe();
  await storage.enqueue(owner, identity(), payload(), signal());
  expect(changed).toHaveBeenCalledOnce();
  storage.dispose();
  reader.dispose();
  expect(channels.size).toBe(0);
});

test('notification failures do not misreport a committed request as a failed write', async () => {
  vi.stubGlobal(
    'BroadcastChannel',
    class {
      postMessage() {
        throw new Error('closed channel');
      }
      close() {}
    }
  );
  const { storage } = connection();
  storage.watch(() => {
    throw new Error('broken observer');
  });
  const request = identity();
  await expect(
    storage.enqueue(owner, request, payload(), signal())
  ).resolves.toBe(true);
  expect(await storage.list(owner, signal())).toMatchObject([
    { id: request.id },
  ]);
});

test('notification delivery skips listeners removed by an earlier listener', async () => {
  const { storage } = connection();
  const removed = vi.fn();
  const added = vi.fn();
  let removeNext = () => {};
  storage.watch(() => {
    removeNext();
    storage.watch(added);
  });
  removeNext = storage.watch(removed);
  await storage.enqueue(owner, identity(), payload(), signal());
  expect(removed).not.toHaveBeenCalled();
  expect(added).not.toHaveBeenCalled();
  await storage.enqueue(owner, identity(), payload(), signal());
  expect(added).toHaveBeenCalledOnce();
});

test('disposal during notification stops later callbacks without undoing committed data', async () => {
  const { storage, databaseName } = connection();
  storage.watch(() => storage.dispose());
  const later = vi.fn();
  storage.watch(later);
  const request = identity();
  await expect(
    storage.enqueue(owner, request, payload(), signal())
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(later).not.toHaveBeenCalled();
  const reopened = connection(databaseName).storage;
  expect(await reopened.list(owner, signal())).toMatchObject([
    { id: request.id },
  ]);
  expect(await reopened.enqueue(owner, request, payload(), signal())).toBe(
    false
  );
});
