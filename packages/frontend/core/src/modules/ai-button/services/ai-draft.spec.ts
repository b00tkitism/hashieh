/**
 * @vitest-environment happy-dom
 */
import 'fake-indexeddb/auto';

import { Framework, MemoryMemento } from '@toeverything/infra';
import { deleteDB, openDB } from 'idb';
import { BehaviorSubject } from 'rxjs';
import { afterEach, expect, test, vi } from 'vitest';

import type { CacheStorage } from '../../storage';
import { type AIDraft, AIDraftService } from './ai-draft';
import { exportDraftRecovery, parseDraftRecovery } from './ai-draft-recovery';
import { AIDraftConflictError, AIDraftStorage } from './ai-draft-storage';
import { AIPendingStorage } from './ai-pending-storage';

const services = new Set<AIDraftService | AIDraftStorage | AIPendingStorage>();
const databases = new Set<string>();
const image = (text: string) =>
  new File([text], 'same-name.png', { type: 'image/png' });
const contents = async (draft: AIDraft) =>
  Promise.all((await draft.getDraft()).images.map(file => file.text()));

function setup() {
  const globalState = new MemoryMemento();
  const files = new MemoryMemento();
  const cache: CacheStorage = {
    get: async <Value>(key: string) => files.get<Value>(key),
    set: vi.fn(async (key, value) => {
      files.set(key, value);
    }),
    del: vi.fn(async key => {
      files.del(key);
    }),
    clear: async () => {
      files.clear();
    },
    keys: async () => files.keys(),
    watch: <Value>(key: string) => files.watch<Value>(key),
  };
  const databaseName = `ai-draft-test-${crypto.randomUUID()}`;
  databases.add(databaseName);
  const pendingDatabaseName = `${databaseName}-pending`;
  databases.add(pendingDatabaseName);
  const framework = new Framework();
  framework.service(AIDraftStorage, () => new AIDraftStorage(databaseName));
  framework.service(
    AIPendingStorage,
    () => new AIPendingStorage(pendingDatabaseName)
  );
  const storage = framework.provider().get(AIDraftStorage);
  const pendingStorage = framework.provider().get(AIPendingStorage);
  services.add(storage);
  services.add(pendingStorage);
  const createManager = (
    serverId = 'server-a',
    baseUrl = 'https://a.example.invalid',
    separateConnection = false
  ) => {
    const account = new BehaviorSubject<{ id: string } | null>({
      id: 'account-a',
    });
    const framework = new Framework();
    framework.service(AIDraftStorage, () => new AIDraftStorage(databaseName));
    const connection = separateConnection
      ? framework.provider().get(AIDraftStorage)
      : storage;
    services.add(connection);
    framework.service(
      AIDraftService,
      () =>
        new AIDraftService(
          connection,
          { server: { id: serverId, baseUrl, account$: account } } as never,
          { globalState } as never,
          cache,
          pendingStorage
        )
    );
    const manager = framework.provider().get(AIDraftService);
    services.add(manager);
    return { manager, account };
  };
  const { manager, account } = createManager();
  const create = (
    workspaceId = 'workspace-a',
    docId: string | undefined = 'doc-a'
  ) => manager.createDraft(workspaceId, docId);
  return {
    manager,
    account,
    storage,
    pendingStorage,
    createManager,
    databaseName,
    globalState,
    files,
    cache,
    create,
    service: create(),
  };
}

afterEach(async () => {
  for (const service of services) service.dispose();
  services.clear();
  vi.restoreAllMocks();
  await Promise.all([...databases].map(name => deleteDB(name)));
  databases.clear();
});

test('equal image names and sizes retain independent bytes after reopening', async () => {
  const { service, create } = setup();
  await service.setDraft({ images: [image('first'), image('other')] });
  expect(await contents(create())).toEqual(['first', 'other']);
  await service.setDraft({ images: [image('third')] });
  expect(await contents(create())).toEqual(['third']);
});

test('pending requests remain separate from the current typed and selected draft', async () => {
  const { service, create } = setup();
  await service.setDraft({
    input: 'unrelated draft',
    docs: ['typed-document'],
    images: [image('draft')],
  });
  const request = { id: 'external-request', createdAt: Date.now() };
  await service.pending.enqueue(request, {
    input: 'external question',
    quote: 'selected quote',
    markdown: '',
    docs: ['selected-document'],
    images: [image('request')],
  });
  const reopened = create();
  expect(await reopened.getDraft()).toMatchObject({
    input: 'unrelated draft',
    docs: ['typed-document'],
  });
  expect(await contents(reopened)).toEqual(['draft']);
  const retained = await reopened.pending.read(request.id);
  expect(retained?.payload).toMatchObject({
    input: 'external question',
    docs: ['selected-document'],
  });
  expect(await retained?.payload.images[0].text()).toBe('request');
});

test('pending handles are immutable and account transitions never retarget old requests', async () => {
  const { service, create, account } = setup();
  const request = { id: 'owned-request', createdAt: Date.now() };
  await service.pending.enqueue(request, {
    input: 'account-a only',
    quote: '',
    markdown: '',
    images: [],
  });
  expect(Object.isFrozen(service.pending.owner)).toBe(true);
  account.next({ id: 'account-b' });
  await expect(service.pending.list()).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(await create().pending.list()).toEqual([]);
  account.next({ id: 'account-a' });
  await expect(service.pending.read(request.id)).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(await create().pending.list()).toMatchObject([
    { id: request.id, input: 'account-a only' },
  ]);
});

test('pending inbox ownership includes server, endpoint, workspace, document and signed-out state', async () => {
  const { service, create, createManager, account } = setup();
  const request = { id: 'isolated-request', createdAt: Date.now() };
  await service.pending.enqueue(request, {
    input: 'private',
    quote: '',
    markdown: '',
    images: [],
  });
  const otherServer = createManager('server-b').manager.createDraft(
    'workspace-a',
    'doc-a'
  );
  const otherEndpoint = createManager(
    'server-a',
    'https://other.example.invalid'
  ).manager.createDraft('workspace-a', 'doc-a');
  for (const other of [
    create('workspace-b'),
    create('workspace-a', 'doc-b'),
    otherServer,
    otherEndpoint,
  ]) {
    expect(await other.pending.list()).toEqual([]);
  }
  account.next(null);
  expect(await create().pending.list()).toEqual([]);
});

test('pending watchers detach on account change and never add account subscriptions per handle', async () => {
  const { service, create, account, pendingStorage } = setup();
  const unwatch = vi.fn();
  vi.spyOn(pendingStorage, 'watch').mockReturnValue(unwatch);
  const callback = vi.fn();
  const stop = service.pending.watch(callback);
  const handles = Array.from({ length: 100 }, () => create().pending);
  expect(handles.every(handle => handle.isCurrent())).toBe(true);
  expect(account.observers).toHaveLength(1);
  account.next({ id: 'account-b' });
  stop();
  expect(unwatch).toHaveBeenCalledOnce();
  expect(callback).not.toHaveBeenCalled();
  service.pending.watch(callback);
  expect(pendingStorage.watch).toHaveBeenCalledOnce();
});

test('owner changes abort a pending attachment read before it can persist', async () => {
  const { service, create, account } = setup();
  const attachment = image('private');
  vi.spyOn(attachment, 'arrayBuffer').mockReturnValue(new Promise(() => {}));
  const writing = service.pending.enqueue(
    { id: 'interrupted-request', createdAt: Date.now() },
    { input: 'private', quote: '', markdown: '', images: [attachment] }
  );
  account.next({ id: 'account-b' });
  await expect(writing).rejects.toMatchObject({ name: 'AbortError' });
  expect(await create().pending.list()).toEqual([]);
  account.next({ id: 'account-a' });
  expect(await create().pending.list()).toEqual([]);
});

test('bound inbox dispatch operations preserve revision and cancellation checks', async () => {
  const { service } = setup();
  const request = { id: 'send-request', createdAt: Date.now() };
  await service.pending.enqueue(request, {
    input: 'question',
    quote: '',
    markdown: '',
    images: [],
  });
  const claim = await service.pending.claim(request.id, 1);
  await service.pending.releaseUnsent(claim);
  const controller = new AbortController();
  controller.abort();
  await expect(
    service.pending.discard(request.id, 3, controller.signal)
  ).rejects.toMatchObject({ name: 'AbortError' });
  const next = await service.pending.claim(request.id, 3);
  await service.pending.acknowledge(next);
  expect(await service.pending.list()).toEqual([]);
});

const completeContext = () => ({
  snapshot: '{"blocks":["selected"]}',
  combinedElementsMarkdown: '**selected elements**',
  html: '<div>selected</div>',
  docs: ['document-a'],
  attachments: [{ sourceId: 'source-a', name: 'selected.pdf' }],
});

test('complete context survives reopening, export and reviewed recovery without aliasing', async () => {
  const { service, create } = setup();
  const context = completeContext();
  const saving = service.setDraft({ input: 'original', ...context });
  context.docs.push('later-document');
  context.attachments[0].name = 'later-name';
  await saving;
  const reopened = create();
  const [restored, simultaneous] = await Promise.all([
    reopened.getDraft(),
    reopened.getDraft(),
  ]);
  expect(restored).toMatchObject(completeContext());
  const exported = await reopened.exportDraft(restored);
  restored.docs!.push('mutated-read');
  restored.attachments![0].name = 'mutated-read';
  expect(simultaneous).toMatchObject(completeContext());
  expect(await reopened.getDraft()).toMatchObject(completeContext());
  const target = create('other-workspace');
  const review = await target.prepareRecovery(exported);
  expect(review.after).toMatchObject(completeContext());
  expect(Object.isFrozen(review.after.docs)).toBe(true);
  expect(Object.isFrozen(review.after.attachments?.[0])).toBe(true);
  expect(await target.applyRecovery(review)).toMatchObject(completeContext());
  expect(await create('other-workspace').getDraft()).toMatchObject(
    completeContext()
  );
});

test('legacy recovery explicitly clears all previously selected context', async () => {
  const { service } = setup();
  await service.setDraft(completeContext());
  const portable = await exportDraftRecovery(
    { input: 'legacy', quote: '', markdown: '', images: [] },
    [],
    new AbortController().signal
  );
  const envelope = JSON.parse(await portable.text());
  envelope.version = 1;
  const review = await service.prepareRecovery(
    new Blob([JSON.stringify(envelope)])
  );
  await service.applyRecovery(review);
  expect(await service.getDraft()).toMatchObject({
    input: 'legacy',
    snapshot: null,
    combinedElementsMarkdown: null,
    html: null,
    docs: [],
    attachments: [],
  });
});

test.each([
  'snapshot',
  'combinedElementsMarkdown',
  'html',
  'docs',
  'attachments',
] as const)('stale %s writes cannot overwrite another view', async field => {
  const { service, create } = setup();
  await service.setDraft(completeContext());
  const other = create();
  await other.getDraft();
  const newer =
    field === 'docs'
      ? ['new-document']
      : field === 'attachments'
        ? [{ sourceId: 'new-source', name: 'new-file' }]
        : 'newer-context';
  await service.setDraft({ [field]: newer });
  await expect(
    other.setDraft({ [field]: completeContext()[field] })
  ).rejects.toBeInstanceOf(AIDraftConflictError);
  expect((await service.getDraft())[field]).toEqual(newer);
});

test('invalid selected context cannot partially commit text or image bytes', async () => {
  const { service, create } = setup();
  await service.setDraft({
    input: 'preserved',
    images: [image('first')],
    ...completeContext(),
  });
  await expect(
    service.setDraft({
      input: 'wrong',
      images: [image('other')],
      docs: [null],
    } as never)
  ).rejects.toThrow();
  expect(await create().getDraft()).toMatchObject({
    input: 'preserved',
    ...completeContext(),
  });
  expect(await contents(create())).toEqual(['first']);
});

test('a legacy stored record upgrades atomically without replacing its image bytes', async () => {
  const { service, create, databaseName } = setup();
  await service.setDraft({ input: 'legacy', images: [image('first')] });
  const database = await openDB(databaseName);
  try {
    const [key] = await database.getAllKeys('drafts');
    const record = await database.get('drafts', key);
    record.version = 1;
    await database.put('drafts', record, key);
    const reopened = create();
    expect(await reopened.getDraft()).toMatchObject({ input: 'legacy' });
    await reopened.setDraft(completeContext());
    const updated = await database.get('drafts', key);
    expect(updated).toMatchObject({
      version: 2,
      input: 'legacy',
      ...completeContext(),
    });
    expect(updated.images).toEqual(record.images);
    expect(await database.count('files')).toBe(1);
    expect(await contents(create())).toEqual(['first']);
  } finally {
    database.close();
  }
});

test('a future record version is never downgraded by an older draft writer', async () => {
  const { service, create, databaseName } = setup();
  await service.setDraft({ input: 'future', ...completeContext() });
  const database = await openDB(databaseName);
  try {
    const [key] = await database.getAllKeys('drafts');
    const record = { ...(await database.get('drafts', key)), version: 4 };
    await database.put('drafts', record, key);
    await expect(create().getDraft()).rejects.toThrow();
    await expect(service.setDraft({ input: 'downgrade' })).rejects.toThrow();
    expect(await database.get('drafts', key)).toEqual(record);
  } finally {
    database.close();
  }
});

test('database deletion rejects a stale write but permits explicit reviewed recovery', async () => {
  const { service, databaseName } = setup();
  await service.setDraft({
    input: 'saved before reset',
    images: [image('first')],
  });
  const original = await service.getDraft();
  const exported = await service.exportDraft(original);
  await deleteDB(databaseName);
  await expect(
    service.setDraft({ input: 'stale edit' })
  ).rejects.toBeInstanceOf(AIDraftConflictError);
  expect(service.issue.value).toBe('conflict');
  expect(await service.getDraft()).toMatchObject({ input: '', images: [] });
  const review = await service.prepareRecovery(exported);
  expect(review.before.input).toBe('');
  await service.applyRecovery(review);
  expect(await service.getDraft()).toMatchObject({ input: original.input });
  expect(await contents(service)).toEqual(['first']);
});

test('a newer database version fails closed without altering stored data or preventing export', async () => {
  const { service, databaseName } = setup();
  await service.setDraft({
    input: 'preserved newer schema',
    images: [image('first')],
  });
  const original = await service.getDraft();
  const newer = await openDB(databaseName, 2);
  try {
    await expect(service.getDraft()).rejects.toMatchObject({
      name: 'VersionError',
    });
    expect(service.issue.value).toBe('storage');
    const recovered = await parseDraftRecovery(
      await service.exportDraft(original),
      new AbortController().signal
    );
    expect(recovered.input).toBe(original.input);
    expect(await recovered.images[0].text()).toBe('first');
    expect(await newer.count('drafts')).toBe(1);
    expect(await newer.count('files')).toBe(1);
  } finally {
    newer.close();
  }
});

test.each(['files', 'drafts', 'delete'] as const)(
  '%s failure rolls back new bytes, metadata and old-file cleanup together',
  async stage => {
    const { service, create, databaseName } = setup();
    await service.setDraft({ input: 'saved input', images: [image('first')] });
    const original = IDBObjectStore.prototype.put;
    const mutation =
      stage === 'delete'
        ? vi
            .spyOn(IDBObjectStore.prototype, 'delete')
            .mockImplementationOnce(() => {
              throw new DOMException('Quota', 'QuotaExceededError');
            })
        : vi
            .spyOn(IDBObjectStore.prototype, 'put')
            .mockImplementation(function (this: IDBObjectStore, value, key) {
              if (this.name === stage)
                throw new DOMException('Quota', 'QuotaExceededError');
              return original.call(this, value, key);
            });
    await expect(
      service.setDraft({
        input: 'unsaved input',
        images: [image('replacement')],
      })
    ).rejects.toBeDefined();
    mutation.mockRestore();
    expect((await service.getDraft()).input).toBe('saved input');
    expect(await contents(create())).toEqual(['first']);
    const database = await openDB(databaseName);
    try {
      expect(await database.count('files')).toBe(1);
    } finally {
      database.close();
    }
  }
);

test.each([
  'workspace',
  'document',
  'account',
  'anonymous',
  'server',
  'endpoint',
  'workspace-chat',
] as const)(
  '%s ownership cannot expose or overwrite another draft',
  async boundary => {
    const { manager, account, service, create, createManager } = setup();
    await service.setDraft({
      input: 'private draft',
      images: [image('first')],
    });
    let other: AIDraft;
    if (boundary === 'workspace') other = create('workspace-b');
    else if (boundary === 'document') other = create('workspace-a', 'doc-b');
    else if (boundary === 'workspace-chat')
      other = manager.createDraft('workspace-a');
    else if (boundary === 'server')
      other = createManager('server-b').manager.createDraft(
        'workspace-a',
        'doc-a'
      );
    else if (boundary === 'endpoint')
      other = createManager(
        'server-a',
        'https://b.example.invalid'
      ).manager.createDraft('workspace-a', 'doc-a');
    else {
      account.next(boundary === 'anonymous' ? null : { id: 'account-b' });
      other = create();
      expect(service.isCurrent()).toBe(false);
      await expect(
        service.setDraft({ input: 'obsolete write' })
      ).rejects.toMatchObject({ name: 'AbortError' });
      await expect(service.getDraft()).rejects.toMatchObject({
        name: 'AbortError',
      });
    }
    expect(await other.getDraft()).toMatchObject({
      input: '',
      images: [],
      missingImages: [],
    });
    await other.setDraft({ input: 'other draft' });
    account.next({ id: 'account-a' });
    expect((await create().getDraft()).input).toBe('private draft');
    expect(await contents(create())).toEqual(['first']);
  }
);

test('profile updates keep the same owner but signing out and back revokes old handles', async () => {
  const { service, account, manager } = setup();
  const owner = manager.owner$.value;
  account.next({ id: 'account-a' });
  expect(service.isCurrent()).toBe(true);
  expect(manager.owner$.value).toBe(owner);
  account.next(null);
  account.next({ id: 'account-a' });
  expect(service.isCurrent()).toBe(false);
  expect(manager.owner$.value).toEqual({
    accountId: 'account-a',
    revision: owner.revision + 2,
  });
});

test('caller mutation cannot change returned or queued state', async () => {
  const { service } = setup();
  const patch = { input: 'original', images: [image('first')] };
  const writing = service.setDraft(patch);
  patch.input = 'later mutation';
  patch.images.length = 0;
  await writing;
  const draft = await service.getDraft();
  draft.input = 'external mutation';
  draft.images.length = 0;
  expect((await service.getDraft()).input).toBe('original');
  expect(await contents(service)).toEqual(['first']);
});

test.each(['account', 'dispose'] as const)(
  '%s invalidation prevents slow attachment preparation from committing',
  async reason => {
    const { service, manager, account, create } = setup();
    await service.setDraft({
      input: 'saved input',
      images: [image('first')],
      ...completeContext(),
    });
    const file = image('replacement');
    const pending = Promise.withResolvers<ArrayBuffer>();
    const read = vi.spyOn(file, 'arrayBuffer').mockReturnValue(pending.promise);
    const writing = service.setDraft({
      input: 'obsolete input',
      images: [file],
      docs: ['obsolete-document'],
      attachments: [{ sourceId: 'obsolete-source', name: 'obsolete.pdf' }],
    });
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    if (reason === 'account') account.next({ id: 'account-b' });
    else manager.dispose();
    pending.resolve(new TextEncoder().encode('replacement').buffer);
    await expect(writing).rejects.toMatchObject({ name: 'AbortError' });
    if (reason === 'account') {
      account.next({ id: 'account-a' });
      expect((await create().getDraft()).input).toBe('saved input');
      expect(await create().getDraft()).toMatchObject(completeContext());
      expect(await contents(create())).toEqual(['first']);
    }
  }
);

test('separate connections merge disjoint fields but reject conflicting stale edits', async () => {
  const { service, createManager } = setup();
  const other = createManager(
    'server-a',
    'https://a.example.invalid',
    true
  ).manager.createDraft('workspace-a', 'doc-a');
  await Promise.all([service.getDraft(), other.getDraft()]);
  await Promise.all([
    service.setDraft({ input: 'first edit' }),
    other.setDraft({ quote: 'independent quote' }),
  ]);
  expect(await service.getDraft()).toMatchObject({
    input: 'first edit',
    quote: 'independent quote',
  });
  await other.getDraft();
  await service.setDraft({ input: 'newer edit' });
  await expect(other.setDraft({ input: 'stale edit' })).rejects.toBeInstanceOf(
    AIDraftConflictError
  );
  expect((await service.getDraft()).input).toBe('newer edit');
});

test('missing attachments remain recorded during text edits instead of being silently dropped', async () => {
  const { service, databaseName, create } = setup();
  await service.setDraft({ input: 'saved', images: [image('first')] });
  const database = await openDB(databaseName);
  try {
    await database.clear('files');
  } finally {
    database.close();
  }
  const reopened = create();
  expect(await reopened.getDraft()).toMatchObject({
    input: 'saved',
    images: [],
    missingImages: [{ name: 'same-name.png', size: 5 }],
  });
  await reopened.setDraft({ input: 'new text' });
  expect((await create().getDraft()).missingImages).toHaveLength(1);
});

test('editing available images preserves missing attachment records until explicitly removed', async () => {
  const { service, databaseName, create } = setup();
  await service.setDraft({ images: [image('first'), image('other')] });
  const database = await openDB(databaseName);
  try {
    const [record] = await database.getAll('drafts');
    await database.delete('files', record.images[0].cacheKey);
  } finally {
    database.close();
  }
  const reopened = create();
  const saved = await reopened.getDraft();
  expect(saved.missingImages).toHaveLength(1);
  await reopened.setDraft({ images: [...saved.images, image('new')] });
  const updated = await create().getDraft();
  expect(updated.missingImages).toHaveLength(1);
  expect(await Promise.all(updated.images.map(file => file.text()))).toEqual([
    'other',
    'new',
  ]);
  expect(reopened.issue.value).toBe('missing');
  await reopened.setDraft({ images: updated.images }, { discardMissing: true });
  expect((await create().getDraft()).missingImages).toEqual([]);
});

test('unsaved draft export works without waiting for a blocked storage operation', async () => {
  const { service, storage } = setup();
  const pending = Promise.withResolvers<never>();
  vi.spyOn(storage, 'read').mockReturnValueOnce(pending.promise);
  const loading = service.getDraft().catch(() => undefined);
  const exported = await service.exportDraft({
    input: 'unsaved text',
    quote: 'unsaved quote',
    markdown: '',
    images: [image('first')],
  });
  const recovered = await parseDraftRecovery(
    exported,
    new AbortController().signal
  );
  expect(recovered.input).toBe('unsaved text');
  expect(await recovered.images[0].text()).toBe('first');
  pending.reject(new Error('Storage unavailable'));
  await loading;
});

test('review does not mutate data, and import is owner-bound, atomic and single-use', async () => {
  const { service, create } = setup();
  await service.setDraft({ input: 'before', images: [image('first')] });
  const file = await exportDraftRecovery(
    {
      input: '  after\n',
      quote: 'quote',
      markdown: 'markdown',
      images: [image('other')],
    },
    [
      {
        name: 'lost.png',
        size: 5,
        type: 'image/png',
        cacheKey: 'untrusted-key',
      },
    ],
    new AbortController().signal
  );
  const review = await service.prepareRecovery(file);
  expect(review.before.input).toBe('before');
  expect(review.after.input).toBe('  after\n');
  expect(Object.isFrozen(review.after.images)).toBe(true);
  expect((await create().getDraft()).input).toBe('before');
  await expect(create().applyRecovery(review)).rejects.toThrow(
    'no longer valid'
  );
  const imported = await service.applyRecovery(review);
  expect(imported.missingImages).toHaveLength(1);
  expect(imported.missingImages[0].cacheKey).not.toBe('untrusted-key');
  expect((await create().getDraft()).input).toBe('  after\n');
  expect(await contents(create())).toEqual(['other']);
  await expect(service.applyRecovery(review)).rejects.toThrow(
    'no longer valid'
  );
});

test('a recovery review expires on an intervening edit even when the previous text is restored', async () => {
  const { service, create } = setup();
  await service.setDraft({ input: 'before' });
  const file = await service.exportDraft({
    input: 'after',
    quote: '',
    markdown: '',
    images: [],
  });
  const review = await service.prepareRecovery(file);
  const peer = create();
  await peer.setDraft({ input: 'other edit' });
  await peer.setDraft({ input: 'before' });
  await expect(service.applyRecovery(review)).rejects.toBeInstanceOf(
    AIDraftConflictError
  );
  expect((await create().getDraft()).input).toBe('before');
});

test('review reports current missing attachment bytes rather than cached missing status', async () => {
  const { service, databaseName } = setup();
  await service.setDraft({ input: 'saved', images: [image('first')] });
  const backup = await service.exportDraft(await service.getDraft());
  const database = await openDB(databaseName);
  try {
    const [key] = await database.getAllKeys('files');
    await database.clear('files');
    expect(
      (await service.prepareRecovery(backup)).before.images[0].missing
    ).toBe(true);
    await service.getDraft();
    await database.put('files', await image('first').arrayBuffer(), key);
    expect(
      (await service.prepareRecovery(backup)).before.images[0].missing
    ).toBe(false);
  } finally {
    database.close();
  }
});

test('cancelled recovery does not start its queued storage work after a blocked read resumes', async () => {
  const { service, storage } = setup();
  const empty = {
    version: 1 as const,
    revision: 0,
    input: '',
    quote: '',
    markdown: '',
    images: [],
  };
  const pending =
    Promise.withResolvers<Awaited<ReturnType<AIDraftStorage['read']>>>();
  const targetRead = vi
    .spyOn(storage, 'read')
    .mockReturnValueOnce(pending.promise);
  const loading = service.getDraft();
  const file = await service.exportDraft({
    input: 'imported',
    quote: '',
    markdown: '',
    images: [],
  });
  const controller = new AbortController();
  const preparing = service.prepareRecovery(file, {
    signal: controller.signal,
  });
  controller.abort();
  await expect(preparing).rejects.toMatchObject({ name: 'AbortError' });
  pending.resolve({ record: empty, state: { ...empty, missingImages: [] } });
  await loading;
  await Promise.resolve();
  expect(targetRead).toHaveBeenCalledOnce();
});

test.each(['account', 'cancel', 'stale', 'failure', 'expired'] as const)(
  '%s recovery approval cannot overwrite the previous saved draft',
  async reason => {
    const { manager, service, create, account, storage } = setup();
    await service.setDraft({ input: 'before', images: [image('first')] });
    const file = await service.exportDraft({
      input: 'after',
      quote: '',
      markdown: '',
      images: [image('other')],
    });
    const review = await service.prepareRecovery(file);
    const controller = new AbortController();
    if (reason === 'account') account.next({ id: 'account-b' });
    else if (reason === 'cancel') controller.abort();
    else if (reason === 'stale')
      await create().setDraft({ input: 'independent update' });
    else if (reason === 'failure')
      vi.spyOn(storage, 'write').mockRejectedValueOnce(new Error('Quota'));
    else
      vi.spyOn(performance, 'now').mockReturnValue(
        performance.now() + 6 * 60 * 1000
      );
    await expect(
      service.applyRecovery(review, { signal: controller.signal })
    ).rejects.toBeDefined();
    account.next({ id: 'account-a' });
    const current = manager.createDraft('workspace-a', 'doc-a');
    expect((await current.getDraft()).input).toBe(
      reason === 'stale' ? 'independent update' : 'before'
    );
    expect(await contents(current)).toEqual(['first']);
  }
);

test('account changes settle a draft read even while database opening is blocked', async () => {
  const { storage, service, account, databaseName } = setup();
  const pending =
    Promise.withResolvers<Awaited<NonNullable<(typeof storage)['database']>>>();
  storage['database'] = pending.promise;
  let failure: unknown;
  const reading = service.getDraft().catch(error => {
    failure = error;
  });
  await Promise.resolve();
  account.next({ id: 'account-b' });
  try {
    await vi.waitFor(
      () => expect(failure).toMatchObject({ name: 'AbortError' }),
      { timeout: 100 }
    );
  } finally {
    const database = await openDB(databaseName, 1, {
      upgrade: database => {
        database.createObjectStore('drafts');
        database.createObjectStore('files');
      },
    });
    pending.resolve(
      database as Awaited<NonNullable<(typeof storage)['database']>>
    );
    await reading;
  }
});

test('an unrelated successful field save cannot hide an unresolved failed draft change', async () => {
  const { service, storage } = setup();
  await service.setDraft({ input: 'saved', images: [image('first')] });
  vi.spyOn(storage, 'write').mockRejectedValueOnce(new Error('Unavailable'));
  await expect(service.setDraft({ quote: 'unsaved quote' })).rejects.toThrow(
    'Unavailable'
  );
  await service.setDraft({ input: 'saved new input' });
  expect(service.issue.value).toBe('storage');
  await service.setDraft({ quote: 'unsaved quote' });
  expect(service.issue.value).toBeUndefined();
  expect(await service.getDraft()).toMatchObject({
    input: 'saved new input',
    quote: 'unsaved quote',
  });
});

test('account invalidation aborts an active transaction without leaving staged files', async () => {
  const { service, account, create, databaseName } = setup();
  await service.setDraft({ input: 'saved', images: [image('first')] });
  const original = IDBObjectStore.prototype.put;
  const put = vi
    .spyOn(IDBObjectStore.prototype, 'put')
    .mockImplementation(function (this: IDBObjectStore, value, key) {
      const request = original.call(this, value, key);
      if (this.name === 'files') account.next({ id: 'account-b' });
      return request;
    });
  await expect(
    service.setDraft({ input: 'obsolete', images: [image('other')] })
  ).rejects.toBeDefined();
  put.mockRestore();
  account.next({ id: 'account-a' });
  expect(await contents(create())).toEqual(['first']);
  expect((await create().getDraft()).input).toBe('saved');
  const database = await openDB(databaseName);
  try {
    expect(await database.count('files')).toBe(1);
  } finally {
    database.close();
  }
});

test('foreign attachment references are rejected without reading or deleting their bytes', async () => {
  const { service, create, databaseName } = setup();
  await service.setDraft({ input: 'saved', images: [image('first')] });
  const database = await openDB(databaseName);
  try {
    const [key] = await database.getAllKeys('drafts');
    const record = await database.get('drafts', key);
    record.images[0].cacheKey = 'another-owner';
    await database.put('drafts', record, key);
    await database.put(
      'files',
      new Uint8Array([1, 2, 3]).buffer,
      'another-owner'
    );
    const reopened = create();
    await expect(reopened.getDraft()).rejects.toThrow(
      'AI draft metadata is invalid'
    );
    await expect(reopened.setDraft({ images: [] })).rejects.toThrow(
      'AI draft metadata is invalid'
    );
    expect(await database.get('drafts', key)).toEqual(record);
    expect(await database.get('files', 'another-owner')).toBeDefined();
  } finally {
    database.close();
  }
});

test('unattributed legacy content is never automatically read, claimed or deleted', async () => {
  const { service, globalState, files, cache } = setup();
  const cacheKey = 'AIDraftFile:legacy.png5';
  files.set(cacheKey, new TextEncoder().encode('first').buffer);
  const legacy = {
    input: 'legacy',
    quote: '',
    markdown: '',
    images: [{ name: 'legacy.png', size: 5, type: 'image/png', cacheKey }],
  };
  globalState.set('AIDrafts', legacy);
  expect(service.hasLegacyDraft()).toBe(true);
  expect(await service.getDraft()).toMatchObject({ input: '', images: [] });
  await service.setDraft({ input: 'new owned text' });
  const exported = JSON.parse(await (await service.exportLegacyDraft()).text());
  expect(exported.owner).toBeNull();
  expect(exported.draft).toEqual(legacy);
  expect(exported.attachments[0].data).toBe(btoa('first'));
  expect(globalState.get('AIDrafts')).toEqual(legacy);
  expect(cache.set).not.toHaveBeenCalled();
  expect(cache.del).not.toHaveBeenCalled();
});

test('legacy export preserves missing-file metadata and never reads unrelated cache entries', async () => {
  const { service, globalState, cache } = setup();
  const read = vi.spyOn(cache, 'get');
  globalState.set('AIDrafts', {
    input: '',
    quote: '',
    markdown: '',
    images: [
      {
        name: 'missing.png',
        size: 3,
        type: 'image/png',
        cacheKey: 'AIDraftFile:missing',
      },
      {
        name: 'unrelated',
        size: 3,
        type: 'image/png',
        cacheKey: 'other-feature',
      },
    ],
  });
  const exported = JSON.parse(await (await service.exportLegacyDraft()).text());
  expect(exported.attachments).toHaveLength(2);
  expect(
    exported.attachments.every((file: { missing: boolean }) => file.missing)
  ).toBe(true);
  expect(read).toHaveBeenCalledExactlyOnceWith('AIDraftFile:missing');
});

const sourceFile = (text = 'source bytes', id = 'file-a') => {
  const file = new File([text], 'source.pdf', { type: 'application/pdf' });
  return {
    kind: 'file' as const,
    id,
    name: file.name,
    size: file.size,
    type: file.type,
    file,
  };
};
const document = (id = 'doc-x') => ({ kind: 'doc' as const, id, name: 'Plan' });
const inspect = async (name: string) => {
  const database = await openDB(name);
  try {
    const [key] = await database.getAllKeys('drafts');
    return {
      record: await database.get('drafts', key),
      files: await database.count('files'),
    };
  } finally {
    database.close();
  }
};

test('only a draft with sources uses the version that older clients refuse to replace', async () => {
  const { service, databaseName } = setup();
  await service.setDraft({ input: 'text' });
  expect((await inspect(databaseName)).record.version).toBe(2);
  await service.setDraft({ sources: [document(), sourceFile()] });
  await service.setDraft({ input: 'more text' });
  const saved = await inspect(databaseName);
  expect(saved.record).toMatchObject({
    version: 3,
    input: 'more text',
    sources: [document(), { kind: 'file', id: 'file-a', size: 12 }],
  });
  expect(saved.record.sources[1]).not.toHaveProperty('file');
  await service.setDraft({ sources: [] });
  const cleared = await inspect(databaseName);
  expect(cleared.record.version).toBe(2);
  expect(cleared.record).not.toHaveProperty('sources');
  expect(cleared.files).toBe(0);
});

test('images and source files do not remove the bytes of each other', async () => {
  const { service, create } = setup();
  await service.setDraft({ images: [image('first')], sources: [sourceFile()] });
  await service.setDraft({ images: [image('second')] });
  await service.setDraft({ sources: [sourceFile('other', 'file-b')] });
  expect(await contents(create())).toEqual(['second']);
  const { sources } = await create().getDraft();
  expect(sources).toHaveLength(1);
  const [source] = sources!;
  expect(await (source as { file: File }).file.text()).toBe('other');
});

test('a failed or cancelled source save keeps the previous sources and bytes', async () => {
  const { service, create, databaseName } = setup();
  await service.setDraft({ input: 'kept', sources: [sourceFile()] });
  const original = IDBObjectStore.prototype.put;
  const mutation = vi
    .spyOn(IDBObjectStore.prototype, 'put')
    .mockImplementation(function (this: IDBObjectStore, value, key) {
      if (this.name === 'files')
        throw new DOMException('Quota', 'QuotaExceededError');
      return original.call(this, value, key);
    });
  await expect(
    service.setDraft({ sources: [sourceFile('new', 'file-b')] })
  ).rejects.toBeDefined();
  mutation.mockRestore();
  expect(service.issue.value).toBe('storage');
  const { sources, input } = await create().getDraft();
  expect(input).toBe('kept');
  expect(sources).toMatchObject([{ id: 'file-a' }]);
  expect(await (sources![0] as { file: File }).file.text()).toBe(
    'source bytes'
  );
  expect((await inspect(databaseName)).files).toBe(1);
});

test('an account change while a source file is read saves it for nobody', async () => {
  const { service, account, create } = setup();
  await service.setDraft({ sources: [document()] });
  const reading = Promise.withResolvers<ArrayBuffer>();
  const source = sourceFile();
  vi.spyOn(source.file, 'arrayBuffer').mockReturnValue(reading.promise);
  const saving = service.setDraft({ sources: [document(), source] });
  await vi.waitFor(() => expect(source.file.arrayBuffer).toHaveBeenCalled());
  account.next({ id: 'account-b' });
  reading.resolve(new ArrayBuffer(source.size));
  await expect(saving).rejects.toMatchObject({ name: 'AbortError' });
  expect((await create().getDraft()).sources).toBeUndefined();
  account.next({ id: 'account-a' });
  expect((await create().getDraft()).sources).toEqual([document()]);
});

test.each([
  [[{ kind: 'doc', id: '', name: '' }]],
  [[{ kind: 'unknown', id: 'a', name: '' }]],
  [[document(), document()]],
  [[{ ...document(), name: 'x'.repeat(1025) }]],
  [Array.from({ length: 257 }, (_, index) => document(`doc-${index}`))],
  [[{ ...sourceFile(), size: 50 * 1024 * 1024 + 1 }]],
  [[{ ...sourceFile(), size: 1 }]],
  [[null]],
  ['sources'],
])('invalid sources are refused without changing the draft', async sources => {
  const { service, create } = setup();
  await service.setDraft({ input: 'kept', sources: [document('kept')] });
  await expect(
    service.setDraft({ input: 'wrong', sources } as never)
  ).rejects.toThrow();
  expect(await create().getDraft()).toMatchObject({
    input: 'kept',
    sources: [document('kept')],
  });
});

test('a recovery without sources clears the saved ones and their bytes', async () => {
  const { service, databaseName } = setup();
  await service.setDraft({ sources: [document(), sourceFile()] });
  const review = await service.prepareRecovery(
    await service.exportDraft({
      input: 'only text',
      quote: '',
      markdown: '',
      images: [],
    })
  );
  expect(review.before.sources).toHaveLength(2);
  expect(review.after.sources).toBeUndefined();
  expect((await service.applyRecovery(review)).sources).toEqual([]);
  expect((await service.getDraft()).sources).toBeUndefined();
  expect((await inspect(databaseName)).files).toBe(0);
});

test('a source added elsewhere during the review expires it', async () => {
  const { service, create } = setup();
  const other = create();
  const review = await service.prepareRecovery(
    await service.exportDraft({
      input: 'recovered',
      quote: '',
      markdown: '',
      images: [],
      sources: [sourceFile()],
    })
  );
  await other.setDraft({ sources: [document()] });
  await expect(service.applyRecovery(review)).rejects.toBeInstanceOf(
    AIDraftConflictError
  );
  expect((await create().getDraft()).sources).toEqual([document()]);
});

test('a pending request refuses composer sources instead of dropping them', async () => {
  const { service } = setup();
  await expect(
    (async () =>
      service.pending.retain(
        { id: crypto.randomUUID(), createdAt: Date.now() },
        {
          input: 'question',
          quote: '',
          markdown: '',
          images: [],
          sources: [document()],
        }
      ))()
  ).rejects.toThrow('selected sources');
  expect(await service.pending.list()).toEqual([]);
});
