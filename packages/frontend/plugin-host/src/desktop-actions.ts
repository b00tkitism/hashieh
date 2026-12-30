import type { App, WebContents } from 'electron';

import type {
  NativeActionOperation,
  NativeActionRegistration,
  NativeActionResponse,
} from '../types/preload';
import { actionAddress, actionId, actionTitle } from './native-action-contract';

type Binding = {
  owner: WebContents;
  registration: NativeActionRegistration;
  close: () => void;
  renew: () => void;
  wait?: (status: 'renew' | 'closed' | 'pressed') => void;
};

const closed = { status: 'closed' } as const;
const unavailable = { status: 'unavailable' } as const;

/** A single active page owns a given link, tray item or badge. Every call
 * to wait is consumed once and belongs to that page alone. */
export class DesktopActions {
  private readonly items = new Map<string, Binding>();
  private update?: () => void;

  constructor(
    private readonly app: Pick<App, 'getBadgeCount' | 'setBadgeCount'>,
    private readonly platform = process.platform
  ) {}

  watchTray(update: () => void) {
    this.update = update;
    return () => {
      if (this.update !== update) return;
      this.update = undefined;
      for (const item of this.items.values())
        if (item.registration.kind === 'tray') item.close();
    };
  }

  trayItems() {
    const result: Array<{ label: string; click: () => void }> = [];
    for (const [id, binding] of this.items) {
      const row = binding.registration;
      if (row.kind !== 'tray') continue;
      result.push({
        label: row.plugin + ' · ' + row.title.replaceAll('&', '&&'),
        click: () => {
          if (this.items.get(id) === binding) binding.wait?.('pressed');
        },
      });
    }
    return result;
  }

  receive(address: string, scheme: string) {
    if (typeof address !== 'string' || address.length > 430) return false;
    for (const binding of this.items.values()) {
      const item = binding.registration;
      if (
        item.kind === 'deepLink' &&
        actionAddress(scheme, item.plugin, item.command) === address
      ) {
        binding.wait?.('pressed');
        return true;
      }
    }
    return false;
  }

  private supportsBadge() {
    return (
      (this.platform === 'darwin' || this.platform === 'linux') &&
      typeof this.app?.setBadgeCount === 'function' &&
      typeof this.app?.getBadgeCount === 'function'
    );
  }

  private badge(count: number): NativeActionResponse | undefined {
    if (
      !this.supportsBadge() ||
      !Number.isInteger(count) ||
      count < 1 ||
      count > 99
    )
      return unavailable;
    try {
      // Never replace another part of the app's badge. A desktop may
      // support the Electron method but have no badge-capable launcher.
      if (this.app.getBadgeCount() !== 0) return { status: 'conflict' };
      if (!this.app.setBadgeCount(count)) return unavailable;
      const visible = this.app.getBadgeCount();
      if (visible !== count) {
        if (!visible) this.app.setBadgeCount(0);
        return unavailable;
      }
    } catch {
      return unavailable;
    }
    return;
  }

  private check(
    row: NativeActionRegistration
  ): NativeActionResponse | undefined {
    if (this.items.size >= 32) return { status: 'limit' };
    if (row.kind === 'badge') {
      for (const item of this.items.values())
        if (item.registration.kind === 'badge') return { status: 'conflict' };
      return this.badge(row.count);
    }
    if (
      (row.kind !== 'tray' && row.kind !== 'deepLink') ||
      (row.kind === 'tray' && !this.update) ||
      typeof row.plugin !== 'string' ||
      typeof row.command !== 'string' ||
      typeof row.title !== 'string' ||
      !row.title ||
      row.title.length > 128 ||
      actionTitle(row.title) !== row.title ||
      !actionAddress('affine', row.plugin, row.command)
    )
      return unavailable;
    for (const binding of this.items.values()) {
      const other = binding.registration;
      if (
        other.kind === row.kind &&
        other.plugin === row.plugin &&
        other.command === row.command
      )
        return { status: 'conflict' };
    }
    return;
  }

  async handle(
    owner: WebContents,
    request: NativeActionOperation
  ): Promise<NativeActionResponse> {
    if (!request || owner.isDestroyed()) return closed;
    if (request.type === 'support')
      return {
        status: 'support',
        available: {
          tray: !!this.update,
          badge: this.supportsBadge(),
          deepLink: true,
          shortcut: false,
          sharedFile: false,
        },
      };
    if (!('id' in request) || !actionId(request.id)) return unavailable;
    const { id } = request;
    const found = this.items.get(id);
    if (request.type === 'bind') {
      if (found) return closed;
      if (
        [...this.items.values()].filter(item => item.owner === owner).length >=
        8
      )
        return { status: 'limit' };
      const refused = this.check(request);
      if (refused) return refused;
      const navigation = (
        _event: unknown,
        _url: string,
        inPlace: boolean,
        mainFrame: boolean
      ) => {
        if (!inPlace && mainFrame) close();
      };
      let timer: ReturnType<typeof setTimeout>;
      const close = () => {
        if (this.items.get(id) !== binding) return;
        this.items.delete(id);
        clearTimeout(timer);
        binding.wait?.('closed');
        owner.off('destroyed', close);
        owner.off('render-process-gone', close);
        owner.off('did-start-navigation', navigation);
        try {
          if (
            request.kind === 'badge' &&
            this.app.getBadgeCount() === request.count
          )
            this.app.setBadgeCount(0);
          if (request.kind === 'tray') this.update?.();
        } catch {
          /* App teardown. */
        }
      };
      const binding: Binding = {
        owner,
        registration: request,
        close,
        renew: () => timer.refresh(),
      };
      this.items.set(id, binding);
      timer = setTimeout(close, 45000);
      try {
        owner.once('destroyed', close);
        owner.once('render-process-gone', close);
        owner.on('did-start-navigation', navigation);
        if (owner.isDestroyed()) {
          close();
          return closed;
        }
        if (request.kind === 'tray') this.update?.();
      } catch {
        close();
        return unavailable;
      }
      return { status: 'bound' };
    }
    if (!found || found.owner !== owner) return closed;
    if (request.type === 'release') {
      found.close();
      return closed;
    }
    if (request.type !== 'wait' || found.wait) return closed;
    return new Promise<NativeActionResponse>(resolve => {
      const timeout = setTimeout(() => finish('renew'), 15000);
      const finish = (status: 'renew' | 'pressed' | 'closed') => {
        clearTimeout(timeout);
        delete found.wait;
        resolve({ status });
      };
      found.wait = finish;
      found.renew();
    });
  }
}
