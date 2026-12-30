/** @vitest-environment happy-dom */
import type { NoticeInput } from '@affine/realtime/record-notices';
import { Framework, LiveData } from '@toeverything/infra';
import { startWith, Subject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { AuthService } from '../../cloud/services/auth';
import { ServerRealtimeService } from '../../cloud/services/realtime';
import { RecordNoticeService } from './record-notices';

const active: RecordNoticeService[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
});
afterEach(() => {
  for (const instance of active.splice(0)) instance.dispose();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function setup(channel: 'mobile' | 'desktop' = 'desktop') {
  const account$ = new LiveData<{ id: string } | null>({ id: 'person' });
  const auth = { session: { account$ } } as unknown as AuthService;
  const events = new Subject<{ changed: true }>();
  const access = new Subject<{ changed: true; reason: string }>();
  const other = new Subject<{ changed: true; reason: string }>();
  const id = crypto.randomUUID();
  const entry = { id, read: false, at: 1 };
  const record = {
    workspaceId: 'workspace',
    extensionId: 'org.example.records',
    type: 'sample',
    id: crypto.randomUUID(),
    values: { title: 'private data' },
  };
  const state = {
    show: true,
    item: entry,
    listLifetime: 120000,
    detailLifetime: 60000,
    open: async () => record as typeof record | null,
    before: async (_input: NoticeInput) => {},
    alter: (_input: NoticeInput, response: unknown) => response,
  };
  const request = vi.fn(async (_operation: string, input: NoticeInput) => {
    const { action, accountId } = input;
    const reply = (fields: object) =>
      state.alter(input, { action, accountId, ...fields });
    await state.before(input);
    switch (action) {
      case 'alert': {
        const { show } = state;
        state.show = false;
        return reply({ show });
      }
      case 'list':
        return reply({
          expiresInMs: state.listLifetime,
          items: [{ ...state.item }],
          unread: state.item.read ? 0 : 1,
        });
      case 'mark':
        state.item = { ...state.item, read: input.read };
        return reply({ id, changed: true });
      case 'open':
        return reply({
          id,
          record: await state.open(),
          expiresInMs: state.detailLifetime,
        });
    }
  });
  const server = {
    request,
    subscribe: (topic: string) =>
      topic === 'notification.records.changed'
        ? events
        : (topic === 'workspace.access.changed' ? access : other).pipe(
            startWith({ type: 'ready' })
          ),
  };
  const framework = new Framework();
  framework.service(AuthService, auth);
  framework.service(
    ServerRealtimeService,
    server as unknown as ServerRealtimeService
  );
  framework.service(RecordNoticeService, [AuthService, ServerRealtimeService]);
  const service = framework.provider().get(RecordNoticeService);
  active.push(service);
  const dismiss = vi.fn(),
    alert = vi.fn(() => dismiss);
  const detach = service.connect(channel, alert);
  return {
    service,
    id,
    state,
    access,
    events,
    request,
    account$,
    alert,
    dismiss,
    detach,
    record,
  };
}

describe('record notification delivery', () => {
  for (const channel of ['desktop', 'mobile'] as const) {
    test(
      'alerts only on the approved ' +
        channel +
        ' channel and refreshes cross-device read state',
      async () => {
        const { service, events, state, request, alert, dismiss, detach, id } =
          setup(channel);
        await vi.advanceTimersByTimeAsync(150);
        expect(service.page$.value.unread).toBe(1);
        expect(alert).toHaveBeenCalledTimes(1);
        expect(alert.mock.calls[0]).toEqual([]);
        expect(request).toHaveBeenCalledWith(
          'notification.records',
          { action: 'alert', accountId: 'person', channel },
          expect.anything()
        );
        expect(JSON.stringify(service.page$.value)).not.toContain('private');
        state.item = { ...state.item, read: true };
        events.next({ changed: true });
        events.next({ changed: true });
        await vi.advanceTimersByTimeAsync(150);
        expect(service.page$.value.items[0].read).toBe(true);
        expect(service.page$.value.unread).toBe(0);
        expect(alert).toHaveBeenCalledTimes(1);
        await service.mark(id, false);
        expect(service.page$.value.unread).toBe(1);
        detach();
        expect(dismiss).toHaveBeenCalled();
        expect(service.page$.value.items).toEqual([]);
      }
    );
  }
  test('first list failure retries with backoff in a visible foreground workspace', async () => {
    const { service, state, alert } = setup();
    let calls = 0;
    state.before = async input => {
      if (input.action === 'list' && ++calls < 3)
        throw new Error('brief outage');
    };
    await vi.advanceTimersByTimeAsync(150);
    expect(service.error$.value).toBe(true);
    expect(service.page$.value.items).toHaveLength(0);
    expect(alert).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(3850);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(150);
    expect(calls).toBe(3);
    expect(service.page$.value.unread).toBe(1);
    expect(alert).toHaveBeenCalledOnce();
    expect(service.error$.value).toBe(false);
  });
  test('an event-triggered read failure recovers without new events and stops retrying after logout', async () => {
    const { service, state, events, account$ } = setup();
    await vi.advanceTimersByTimeAsync(150);
    let calls = 0;
    state.before = async input => {
      if (input.action === 'list' && ++calls !== 2)
        throw new Error('brief outage');
    };
    state.item = { ...state.item, read: true };
    events.next({ changed: true });
    await vi.advanceTimersByTimeAsync(150);
    expect(service.page$.value.items).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(service.page$.value.items[0].read).toBe(true);
    expect(service.error$.value).toBe(false);
    events.next({ changed: true });
    await vi.advanceTimersByTimeAsync(150);
    account$.setValue(null);
    await vi.advanceTimersByTimeAsync(65000);
    expect(calls).toBe(3);
    expect(service.page$.value.items).toHaveLength(0);
    expect(service.error$.value).toBe(false);
  });
  test('a mobile alert expires even if touch leaves the native toast paused', async () => {
    const { dismiss, alert, detach } = setup('mobile');
    await vi.advanceTimersByTimeAsync(4500);
    expect(alert).toHaveBeenCalledOnce();
    expect(dismiss).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(150);
    expect(dismiss).toHaveBeenCalledOnce();
    detach();
    expect(dismiss).toHaveBeenCalledOnce();
  });
  test('one wakeup drains a burst without stacking alerts and disposal ends the drain', async () => {
    const { state, alert, dismiss, events, detach } = setup();
    await vi.advanceTimersByTimeAsync(150);
    expect(alert).toHaveBeenCalledOnce();
    state.show = true;
    events.next({ changed: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(alert).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(4100);
    expect(alert).toHaveBeenCalledTimes(2);
    expect(dismiss).toHaveBeenCalledOnce();
    state.show = true;
    detach();
    await vi.advanceTimersByTimeAsync(10000);
    expect(alert).toHaveBeenCalledTimes(2);
  });
  test('an open reports unavailable when initial access observation fails', async () => {
    const { service, access, id } = setup();
    await vi.advanceTimersByTimeAsync(150);
    access.error(new Error('access unavailable'));
    await service.open(id);
    expect(service.detail$.value).toEqual({ id, error: true });
    expect(access.observed).toBe(false);
  });
  test('an open obtains a second snapshot under live listeners, dropping it on revocation', async () => {
    const { service, access, id, state, record } = setup();
    await vi.advanceTimersByTimeAsync(150);
    let opens = 0;
    state.open = async () => ({
      ...record,
      values: { title: ++opens === 1 ? 'older' : 'fresh' },
    });
    await service.open(id);
    expect(opens).toBe(2);
    expect(service.detail$.value?.data?.values).toEqual({ title: 'fresh' });
    access.next({ changed: true, reason: 'quota-state-changed' });
    expect(service.detail$.value?.data?.values).toEqual({ title: 'fresh' });
    access.next({ changed: true, reason: 'policy-updated' });
    expect(service.detail$.value).toBeNull();
    expect(access.observed).toBe(false);
  });
  test('a revoked second snapshot and changed destination cannot leave stale fields visible', async () => {
    const { service, id, state, record } = setup();
    await vi.advanceTimersByTimeAsync(150);
    let reads = 0;
    state.open = async () => (++reads === 1 ? record : null);
    await service.open(id);
    expect(service.detail$.value).toEqual({ id, error: true });
    reads = 0;
    state.open = async () =>
      ++reads === 1 ? record : { ...record, id: crypto.randomUUID() };
    await service.open(id);
    expect(service.detail$.value).toEqual({ id, error: true });
  });
  test('discard pending work and dismiss all previews on account loss', async () => {
    const { service, id, state, account$, record, dismiss } = setup();
    await vi.advanceTimersByTimeAsync(150);
    let finish!: () => void;
    state.open = () =>
      new Promise(resolve => {
        finish = () => resolve(record);
      });
    const pending = service.open(id);
    await vi.advanceTimersByTimeAsync(0);
    account$.setValue(null);
    finish();
    await pending;
    expect(service.detail$.value).toBeNull();
    expect(service.page$.value.unread).toBe(0);
    expect(dismiss).toHaveBeenCalledOnce();
  });
  test('temporary access expires without a broadcast including when device clocks differ', async () => {
    const { service, id, state } = setup();
    state.detailLifetime = 40;
    state.listLifetime = 150;
    await vi.advanceTimersByTimeAsync(120);
    await service.open(id);
    expect(service.detail$.value?.data?.id).toBeTruthy();
    await vi.advanceTimersByTimeAsync(41);
    expect(service.detail$.value).toBeNull();
    state.before = async input => {
      if (input.action === 'list') throw new Error('no access');
    };
    await vi.advanceTimersByTimeAsync(151);
    expect(service.page$.value.unread).toBe(0);
    expect(service.page$.value.items).toEqual([]);
  });
  test('time in flight cannot be added back to a temporary read', async () => {
    const { service, id, state } = setup();
    await vi.advanceTimersByTimeAsync(150);
    state.detailLifetime = 25;
    state.before = async input => {
      if (input.action === 'open')
        await new Promise(resolve => setTimeout(resolve, 30));
    };
    const open = service.open(id);
    await vi.advanceTimersByTimeAsync(31);
    await open;
    expect(service.detail$.value).toEqual({ id, error: true });
  });
  test('a hidden window cannot consume alerts and malformed previews are dropped', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const { service, request, state, alert } = setup('mobile');
    await vi.advanceTimersByTimeAsync(150);
    expect(request).not.toHaveBeenCalled();
    state.alter = (input, answer) =>
      input.action === 'list'
        ? {
            ...(answer as object),
            items: [{ ...state.item, title: 'private' }],
          }
        : answer;
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(150);
    expect(alert).not.toHaveBeenCalled();
    expect(service.page$.value.items).toEqual([]);
  });
});
