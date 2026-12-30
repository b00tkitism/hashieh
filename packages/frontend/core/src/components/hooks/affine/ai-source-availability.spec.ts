import { UserFriendlyError } from '@affine/error';
import { Framework, LiveData } from '@toeverything/infra';
import { expect, test, vi } from 'vitest';

import { GuardService } from '../../../modules/permissions/services/guard';
import { GuardStore } from '../../../modules/permissions/stores/guard';
import {
  createSourceAvailability,
  createSourceLookup,
} from './ai-source-availability';

const active = () => new AbortController().signal;

function setup() {
  const docs = new Map([['doc', { trash$: new LiveData(false) }]]);
  const ready$ = new LiveData(true);
  const tags$ = new LiveData([{ id: 'tag' }]);
  const collectionMetas$ = new LiveData([{ id: 'collection', name: 'Work' }]);
  const can = vi.fn().mockResolvedValue(true);
  const isAvailable = createSourceAvailability({
    docsService: {
      list: {
        isReady$: ready$,
        doc$: (id: string) => ({ value: docs.get(id) }),
      },
    } as never,
    tagService: { tagList: { tags$ } } as never,
    collectionService: {
      collectionMetas$,
      collectionDataReady$: ready$,
    } as never,
    guardService: { can } as never,
  });
  return { docs, ready$, tags$, collectionMetas$, can, isAvailable };
}

test('existing readable sources are available and missing ones are not', async () => {
  const { isAvailable } = setup();
  for (const kind of ['doc', 'tag', 'collection'] as const) {
    expect(await isAvailable({ kind, id: kind }, active())).toBe(true);
    expect(await isAvailable({ kind, id: 'missing' }, active())).toBe(false);
  }
});

test('a document in the trash or without read access is unavailable', async () => {
  const { isAvailable, docs, can } = setup();
  can.mockResolvedValueOnce(false);
  expect(await isAvailable({ kind: 'doc', id: 'doc' }, active())).toBe(false);
  expect(can).toHaveBeenCalledWith('Doc_Read', 'doc');
  docs.get('doc')!.trash$.value = true;
  expect(await isAvailable({ kind: 'doc', id: 'doc' }, active())).toBe(false);
});

test('a document deleted during the access check is unavailable', async () => {
  const { isAvailable, docs, can } = setup();
  const access = Promise.withResolvers<boolean>();
  can.mockReturnValueOnce(access.promise);
  const checking = isAvailable({ kind: 'doc', id: 'doc' }, active());
  await vi.waitFor(() => expect(can).toHaveBeenCalled());
  docs.delete('doc');
  access.resolve(true);
  expect(await checking).toBe(false);
});

test('an unknown answer is an error, not a missing document', async () => {
  const { isAvailable, can } = setup();
  can.mockRejectedValueOnce(new Error('offline'));
  await expect(
    isAvailable({ kind: 'doc', id: 'doc' }, active())
  ).rejects.toThrow('offline');
});

test('nothing is called missing before the workspace list is loaded', async () => {
  const { isAvailable, ready$, tags$ } = setup();
  ready$.value = false;
  const settled = vi.fn();
  const checking = isAvailable({ kind: 'tag', id: 'later' }, active());
  checking.then(settled, settled);
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(settled).not.toHaveBeenCalled();
  tags$.value = [{ id: 'later' }];
  ready$.value = true;
  expect(await checking).toBe(true);
});

test('a cancelled check stops waiting', async () => {
  const { isAvailable, ready$ } = setup();
  ready$.value = false;
  const controller = new AbortController();
  const checking = isAvailable({ kind: 'doc', id: 'later' }, controller.signal);
  controller.abort();
  await expect(checking).rejects.toBeDefined();
});

/** An ordinary member: every permission is asked from the server. */
function member(gql: (options: any) => Promise<unknown>) {
  const workspaceService = {
    workspace: { id: 'workspace', flavour: 'cloud', openOptions: {} },
  } as never;
  const framework = new Framework();
  framework.store(
    GuardStore,
    () => new GuardStore(workspaceService, { server: { gql } } as never)
  );
  framework.service(
    GuardService,
    container =>
      new GuardService(container.get(GuardStore), workspaceService, {
        permission: {
          isOwner$: new LiveData(false),
          isAdmin$: new LiveData(false),
          waitForRevalidation: async () => {},
        },
      } as never)
  );
  const docs = new Map([['doc', { trash$: new LiveData(false) }]]);
  return createSourceAvailability({
    docsService: {
      list: {
        isReady$: new LiveData(true),
        doc$: (id: string) => ({ value: docs.get(id) }),
      },
    } as never,
    tagService: {} as never,
    collectionService: {} as never,
    guardService: framework.provider().get(GuardService),
  });
}
const refusal = (name: string) =>
  new UserFriendlyError({
    status: 404,
    code: name,
    type: name,
    name,
    message: name,
  } as never);
const allowed = {
  workspace: { doc: { permissions: { Doc_Read: true } } },
};

test('a document the server does not have yet is available, a refused one is not', async () => {
  const gql = vi.fn().mockRejectedValueOnce(refusal('DOC_NOT_FOUND'));
  const isAvailable = member(gql);
  expect(await isAvailable({ kind: 'doc', id: 'doc' }, active())).toBe(true);
  gql.mockRejectedValueOnce(refusal('DOC_ACTION_DENIED'));
  expect(await isAvailable({ kind: 'doc', id: 'doc' }, active())).toBe(false);
  gql.mockRejectedValueOnce(refusal('INTERNAL_SERVER_ERROR'));
  await expect(
    isAvailable({ kind: 'doc', id: 'doc' }, active())
  ).rejects.toBeDefined();
});

test('a known permission is only reused when the caller accepts it', async () => {
  const gql = vi.fn().mockResolvedValue(allowed);
  const isAvailable = member(gql);
  const source = { kind: 'doc', id: 'doc' } as const;
  for (let index = 0; index < 3; index++)
    expect(await isAvailable(source, active(), { cached: true })).toBe(true);
  expect(gql).toHaveBeenCalledOnce();
  gql.mockRejectedValue(refusal('DOC_ACTION_DENIED'));
  expect(await isAvailable(source, active())).toBe(false);
  expect(gql).toHaveBeenCalledTimes(2);
  gql.mockResolvedValue(allowed);
  expect(await isAvailable(source, active(), { cached: true })).toBe(true);
});

test('the lookup never waits and separates missing from unknown', () => {
  const ready$ = new LiveData(false);
  const trash$ = new LiveData(false);
  const find = createSourceLookup({
    docsService: {
      list: {
        isReady$: ready$,
        doc$: (id: string) => ({
          value: id === 'doc' ? { trash$ } : undefined,
        }),
      },
    } as never,
    tagService: {
      tagList: {
        tagMetas$: new LiveData([{ id: 'tag', name: 'Urgent' }]),
      },
    } as never,
    collectionService: {
      collectionMetas$: new LiveData([{ id: 'collection', name: 'Work' }]),
      collectionDataReady$: ready$,
    } as never,
    getDocTitle: id => `Title of ${id}`,
  });
  expect(find({ kind: 'doc', id: 'doc' })).toEqual({ name: 'Title of doc' });
  expect(find({ kind: 'tag', id: 'tag' })).toEqual({ name: 'Urgent' });
  expect(find({ kind: 'collection', id: 'collection' })).toEqual({
    name: 'Work',
  });
  for (const kind of ['doc', 'tag', 'collection'] as const)
    expect(find({ kind, id: 'other' })).toBeUndefined();
  ready$.value = true;
  for (const kind of ['doc', 'tag', 'collection'] as const)
    expect(find({ kind, id: 'other' })).toBe('missing');
  trash$.value = true;
  expect(find({ kind: 'doc', id: 'doc' })).toBe('missing');
});
