import { Framework } from '@toeverything/infra';
import { html } from 'lit';
import { expect, test, vi } from 'vitest';

import { WorkbenchService } from '../../workbench/services/workbench';
import { PeekViewEntity } from './peek-view';

vi.mock('@blocksuite/affine/inlines/reference', () => ({
  AffineReference: class {},
}));
vi.mock('../../navigation', () => ({ resolveLinkToDoc: vi.fn() }));
vi.mock('../../workbench/services/workbench', () => ({
  WorkbenchService: class {},
}));

function fixture() {
  const framework = new Framework();
  framework
    .service(WorkbenchService, {} as WorkbenchService)
    .entity(PeekViewEntity, [WorkbenchService]);
  return framework.provider().createEntity(PeekViewEntity);
}

test('replacing a peek for the same target detaches cancellation from the previous request', async () => {
  using view = fixture();
  const target = {};
  const first = new AbortController();
  const remove = vi.spyOn(first.signal, 'removeEventListener');
  await view.open(target, html`first`, first.signal);
  const second = new AbortController();
  const detach = vi.spyOn(second.signal, 'removeEventListener');
  await view.open(target, html`second`, second.signal);
  expect(remove).toHaveBeenCalledTimes(1);
  first.abort();
  expect(view.show$.value?.value).toBe(true);
  second.abort();
  expect(view.show$.value?.value).toBe(false);
  expect(detach).toHaveBeenCalledTimes(1);
});

test('pre-cancelled opens do not displace a visible peek and close releases the listener', async () => {
  using view = fixture();
  const request = new AbortController();
  const remove = vi.spyOn(request.signal, 'removeEventListener');
  const template = html`existing`;
  await view.open({}, template, request.signal);
  await view.open({}, html`late`, AbortSignal.abort());
  expect(view.active$.value?.info).toEqual({ type: 'template', template });
  expect(view.show$.value?.value).toBe(true);
  view.close();
  expect(remove).toHaveBeenCalledTimes(1);
});

test('disposing the viewer releases its last active request', async () => {
  const view = fixture();
  const request = new AbortController();
  const remove = vi.spyOn(request.signal, 'removeEventListener');
  await view.open({}, html`pending`, request.signal);
  view.dispose();
  expect(remove).toHaveBeenCalledTimes(1);
});
test('private request content is cleared on close without removing a replacement', async () => {
  using view = fixture();
  const first = {
    type: 'template' as const,
    template: html`private`,
    previewRequestId: 'first',
  };
  await view.open(first);
  view.close();
  expect(view.active$.value).toBeNull();

  const second = {
    type: 'doc' as const,
    docRef: { docId: 'note' },
    previewRequestId: 'second',
  };
  await view.open(first);
  const listener = view.show$.subscribe(show => {
    if (show && !show.value) void view.open(second);
  });
  view.close();
  listener.unsubscribe();
  expect(view.active$.value?.info).toBe(second);
  expect(view.show$.value?.value).toBe(true);
  view.close();
  expect(view.active$.value).toBeNull();

  const ordinary = { type: 'template' as const, template: html`ordinary` };
  await view.open(ordinary);
  view.close();
  expect(view.active$.value?.info).toBe(ordinary);
});
