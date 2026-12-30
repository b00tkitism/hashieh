import type { GlobalShortcut, WebContents } from 'electron';

import type {
  SystemShortcutReply,
  SystemShortcutRequest,
} from '../types/preload';
import { systemShortcutKey } from './system-shortcut-keys';

type Binding = {
  owner: WebContents;
  accelerator: string;
  closed: () => void;
  refresh: () => void;
  wait?: (reply: SystemShortcutReply) => void;
};

const validId = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id);

/**
 * Main-process registrations never outlive their page. A private wait is
 * consumed once, so a held key cannot build up work in a busy renderer.
 * No global IPC broadcast or raw keyboard events.
 */
export class DesktopShortcuts {
  private readonly bindings = new Map<string, Binding>();

  constructor(
    private readonly system: Pick<GlobalShortcut, 'register' | 'unregister'>
  ) {}

  async handle(
    owner: WebContents,
    request: SystemShortcutRequest
  ): Promise<SystemShortcutReply> {
    if (!request || !validId(request.id) || owner.isDestroyed())
      return 'closed';
    const { id } = request;
    const found = this.bindings.get(id);
    if (request.type === 'bind') {
      const { keybinding, replace } = request;
      if (found || !systemShortcutKey(keybinding) || !this.system)
        return 'unavailable';
      const previous =
        replace === undefined ? undefined : this.bindings.get(replace);
      if (
        replace !== undefined &&
        (!validId(replace) || previous?.owner !== owner)
      )
        return 'closed';
      if (
        !previous &&
        (this.bindings.size >= 64 ||
          [...this.bindings.values()].filter(item => item.owner === owner)
            .length >= 8)
      )
        return 'unavailable';
      const accelerator = keybinding.replace('$mod', 'CommandOrControl');
      for (const binding of this.bindings.values()) {
        if (binding.accelerator === accelerator) return 'conflict';
      }
      const pressed = () => {
        if (this.bindings.get(id) === binding) binding.wait?.('pressed');
      };
      const navigation = (
        _event: unknown,
        _url: string,
        inPlace: boolean,
        mainFrame: boolean
      ) => {
        if (!inPlace && mainFrame) closed();
      };
      let timer: ReturnType<typeof setTimeout>;
      const closed = () => {
        if (this.bindings.get(id) !== binding) return;
        this.bindings.delete(id);
        clearTimeout(timer);
        binding.wait?.('closed');
        owner.off('destroyed', closed);
        owner.off('render-process-gone', closed);
        owner.off('did-start-navigation', navigation);
        try {
          this.system.unregister(accelerator);
        } catch {
          /* quitting */
        }
      };
      const binding: Binding = {
        owner,
        accelerator,
        closed,
        refresh: () => timer.refresh(),
      };
      try {
        if (!this.system.register(accelerator, pressed)) return 'conflict';
      } catch {
        return 'unavailable';
      }
      this.bindings.set(id, binding);
      // The renderer must acknowledge registration and ask for the next
      // press. A hung renderer loses the key after a bounded grace period.
      timer = setTimeout(closed, 45000);
      owner.once('destroyed', closed);
      owner.once('render-process-gone', closed);
      owner.on('did-start-navigation', navigation);
      if (owner.isDestroyed()) {
        closed();
        return 'closed';
      }
      previous?.closed();
      return 'bound';
    }
    if (!found || found.owner !== owner) return 'closed';
    if (request.type === 'release') {
      found.closed();
      return 'closed';
    }
    if (request.type !== 'wait' || found.wait) return 'closed';
    return new Promise<SystemShortcutReply>(resolve => {
      const renew = setTimeout(() => finish('renew'), 15000);
      const finish = (reply: SystemShortcutReply) => {
        clearTimeout(renew);
        delete found.wait;
        resolve(reply);
      };
      found.wait = finish;
      found.refresh();
    });
  }
}
