import {
  type NoticeInput,
  noticeReply,
  type RecordNoticeDetails,
  type RecordNoticeEntry,
} from '@affine/realtime/record-notices';
import { LiveData, Service } from '@toeverything/infra';
import { Subscription } from 'rxjs';

import type { AuthService } from '../../cloud/services/auth';
import type { ServerRealtimeService } from '../../cloud/services/realtime';
import { inspectRecordNotice } from './record-notice-detail';

type Channel = 'desktop' | 'mobile';
type Alert = () => () => void;
type Result = {
  items: RecordNoticeEntry[];
  unread: number;
  next?: string;
  older?: boolean;
};
type Detail = { id: string; data?: RecordNoticeDetails; error?: boolean };
type Owner = { accountId: string; stop: AbortController; onPage?: () => void };
const empty: Result = { items: [], unread: 0 };

export class RecordNoticeService extends Service {
  constructor(
    private readonly auth: AuthService,
    private readonly server: ServerRealtimeService
  ) {
    super();
  }

  readonly page$ = new LiveData<Result>(empty);
  readonly detail$ = new LiveData<Detail | null>(null);
  readonly writing$ = new LiveData<string | null>(null);
  readonly error$ = new LiveData(false);
  private owner?: Owner;
  private detail?: AbortController;
  private reader?: AbortController;
  private pageTimer?: ReturnType<typeof setTimeout>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private delay = 1000;
  private clearPage() {
    clearTimeout(this.pageTimer);
    this.pageTimer = undefined;
    this.page$.setValue(empty);
    this.close();
  }
  private detach?: () => void;
  private after?: string;
  private serial = 0;

  private async request(input: NoticeInput, signal: AbortSignal) {
    signal.throwIfAborted();
    if (input.accountId !== this.auth.session.account$.value?.id)
      throw new Error('Account changed');
    // Subtract the entire request duration, including server work, from the
    // server-issued lifetime. Client clock offsets cannot extend access.
    const start = performance.now(),
      wall = Date.now();
    const raw = await this.server.request('notification.records', input, {
      signal,
      timeoutMs: 10000,
    });
    signal.throwIfAborted();
    const result = noticeReply.safeParse(raw);
    if (
      !result.success ||
      input.accountId !== this.auth.session.account$.value?.id ||
      result.data.accountId !== input.accountId ||
      result.data.action !== input.action ||
      ('id' in input && (!('id' in result.data) || input.id !== result.data.id))
    )
      throw new Error('Record notice unavailable');
    if ('expiresInMs' in result.data) {
      const elapsed = Math.max(0, Date.now() - wall, performance.now() - start);
      result.data.expiresInMs = Math.floor(result.data.expiresInMs - elapsed);
      if (result.data.expiresInMs <= 0)
        throw new Error('Record notice expired');
    }
    return result.data;
  }

  /** Mounted once per foreground workspace. Account-only server state
   * stays in memory and never enters the shared notification count cache. */
  connect(channel: Channel, alert: Alert) {
    this.detach?.();
    const session = new Subscription();
    let release: (() => void) | undefined;
    session.add(
      this.auth.session.account$.subscribe(account => {
        if (account?.id === this.owner?.accountId) return;
        release?.();
        release = account?.id
          ? this.listen(account.id, channel, alert)
          : undefined;
      })
    );
    const detach = () => {
      session.unsubscribe();
      release?.();
      release = undefined;
      if (this.detach === detach) this.detach = undefined;
    };
    this.detach = detach;
    return detach;
  }

  private listen(accountId: string, channel: Channel, alert: Alert) {
    const owner: Owner = { accountId, stop: new AbortController() };
    this.owner = owner;
    const { signal } = owner.stop;
    const visible = () =>
      document.visibilityState === 'visible' && navigator.onLine !== false;
    let dismiss: (() => void) | undefined;
    let pending: ReturnType<typeof setTimeout> | undefined;
    let claims = false;
    let tryAgain = false;
    let cooldown: ReturnType<typeof setTimeout> | undefined;
    const reset = () => {
      clearTimeout(pending);
      clearTimeout(cooldown);
      pending = undefined;
      cooldown = undefined;
      tryAgain = false;
      this.serial++;
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
      this.delay = 1000;
      this.reader?.abort();
      this.clearPage();
      this.error$.setValue(false);
      this.writing$.setValue(null);
      dismiss?.();
      dismiss = undefined;
    };
    const claim = async () => {
      if (
        signal.aborted ||
        !visible() ||
        cooldown !== undefined ||
        !this.page$.value.unread
      )
        return;
      if (claims) {
        tryAgain = true;
        return;
      }
      claims = true;
      const serial = this.serial;
      try {
        const result = await this.request(
          { action: 'alert', accountId, channel },
          signal
        );
        if (
          result.action === 'alert' &&
          result.show &&
          visible() &&
          serial === this.serial &&
          !signal.aborted
        ) {
          tryAgain = true;
          dismiss?.();
          const release = alert();
          if (channel === 'mobile') {
            // Touch browsers can synthesize mouseenter without mouseleave.
            // Sonner pauses its timer indefinitely then, so bound the visible
            // lifetime independently of hover and release it on teardown.
            const expire = setTimeout(() => {
              dismiss = undefined;
              release();
            }, 4500);
            dismiss = () => {
              clearTimeout(expire);
              release();
            };
          } else dismiss = release;
        }
      } catch {
        // The authorized inbox remains usable if alerts are unavailable.
      } finally {
        claims = false;
        // A single wakeup may represent many events. Drain the account's
        // pending claims one at a time without stacking visible alerts.
        if (
          tryAgain &&
          !signal.aborted &&
          visible() &&
          this.page$.value.unread
        ) {
          cooldown = setTimeout(() => {
            cooldown = undefined;
            owner.onPage?.();
          }, 5000);
        }
        tryAgain = false;
      }
    };
    owner.onPage = () => {
      claim().catch(() => {});
    };
    const refresh = () => {
      if (signal.aborted) return;
      if (!visible()) {
        reset();
        return;
      }
      this.close();
      if (pending !== undefined) return;
      pending = setTimeout(() => {
        pending = undefined;
        this.reload().catch(() => {});
      }, 100);
    };
    let pollInstead = false;
    const disconnected = () => {
      reset();
      // On a terminal topic failure there will be no further wakeups,
      // including while this account has an empty list.
      pollInstead = true;
      refresh();
    };
    const events = this.server
      .subscribe('notification.records.changed', {})
      .subscribe({
        next: refresh,
        complete: disconnected,
        error: disconnected,
      });
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    window.addEventListener('offline', reset);
    const interval = setInterval(() => {
      if (
        visible() &&
        this.retryTimer === undefined &&
        (pollInstead || this.page$.value.items.length)
      )
        this.reload(this.after).catch(() => {});
    }, 60000);
    refresh();
    return () => {
      events.unsubscribe();
      clearInterval(interval);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
      window.removeEventListener('offline', reset);
      owner.stop.abort();
      reset();
      if (this.owner === owner) this.owner = undefined;
      this.after = undefined;
    };
  }

  async reload(after?: string): Promise<boolean> {
    const owner = this.owner;
    if (
      !owner ||
      document.visibilityState !== 'visible' ||
      navigator.onLine === false
    )
      return false;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.reader?.abort();
    const reader = new AbortController();
    this.reader = reader;
    try {
      const answer = await this.request(
        { accountId: owner.accountId, action: 'list', first: 8, after },
        reader.signal
      );
      if (reader.signal.aborted || this.owner !== owner) return false;
      if (
        answer.action !== 'list' ||
        answer.items.length > 8 ||
        new Set(answer.items.map(row => row.id)).size !== answer.items.length ||
        (answer.next && answer.next === after)
      )
        throw new Error('Unexpected page');
      if (after && !answer.items.length) return await this.reload();
      const { items, next, unread } = answer;
      if (
        this.detail$.value &&
        !items.some(row => row.id === this.detail$.value?.id)
      )
        this.close();
      this.after = after;
      clearTimeout(this.pageTimer);
      if (items.length || unread)
        this.pageTimer = setTimeout(() => {
          if (this.owner !== owner) return;
          this.clearPage();
          this.reload().catch(() => {});
        }, answer.expiresInMs);
      this.page$.setValue({ items, next, unread, older: !!after });
      this.error$.setValue(false);
      this.delay = 1000;
      owner.onPage?.();
      return true;
    } catch {
      if (!reader.signal.aborted && this.owner === owner) {
        this.error$.setValue(true);
        this.clearPage();
        // One account-scoped retry, with backoff even on the first empty
        // read. Mutating requests are never replayed by this timer.
        this.retryTimer = setTimeout(() => {
          this.retryTimer = undefined;
          if (this.owner === owner) this.reload(after).catch(() => {});
        }, this.delay);
        this.delay = Math.min(60000, this.delay * 4);
      }
      return false;
    }
  }

  async mark(id: string, read: boolean) {
    const owner = this.owner;
    if (!owner || this.writing$.value) return;
    const serial = this.serial;
    this.writing$.setValue(id);
    try {
      const result = await this.request(
        { action: 'mark', accountId: owner.accountId, id, read },
        owner.stop.signal
      );
      if (result.action !== 'mark')
        throw new Error('Unexpected acknowledgement');
      if (this.owner === owner && serial === this.serial)
        await this.reload(this.after);
    } catch {
      if (this.owner === owner && serial === this.serial)
        this.error$.setValue(true);
    } finally {
      if (this.owner === owner && serial === this.serial)
        this.writing$.setValue(null);
    }
  }
  close() {
    this.detail?.abort();
    this.detail = undefined;
    this.detail$.setValue(null);
  }
  async open(id: string) {
    this.close();
    const owner = this.owner;
    if (!owner) return;
    const detail = new AbortController();
    this.detail = detail;
    this.detail$.setValue({ id });
    const invalidate = () => {
      if (this.detail !== detail) return;
      this.close();
      this.reload().catch(() => {});
    };
    try {
      let duration = 0;
      const data = await inspectRecordNotice(
        this.server,
        async signal => {
          const reply = await this.request(
            { action: 'open', accountId: owner.accountId, id },
            signal
          );
          if (reply.action !== 'open') return null;
          duration = reply.expiresInMs;
          return reply.record;
        },
        detail.signal,
        invalidate
      );
      if (this.detail !== detail) return;
      if (!data) throw new Error('Record unavailable');
      this.detail$.setValue({ id, data });
      const expire = setTimeout(invalidate, duration);
      detail.signal.addEventListener('abort', () => clearTimeout(expire), {
        once: true,
      });
    } catch {
      if (this.detail !== detail) return;
      detail.abort();
      this.detail = undefined;
      this.detail$.setValue({ id, error: true });
    }
  }
  override dispose() {
    this.detach?.();
    super.dispose();
  }
}
