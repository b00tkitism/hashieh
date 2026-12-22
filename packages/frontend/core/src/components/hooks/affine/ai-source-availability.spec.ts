import { LiveData } from '@toeverything/infra';
import { expect, test, vi } from 'vitest';

import { createSourceAvailability } from './ai-source-availability';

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
