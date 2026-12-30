import { I18n } from '@affine/i18n';

import type { BootGuard } from './boot-guard';
import { errorText } from './errors';
import { platformFiles } from './files';
import { type Disposable, Lifetime, Signal } from './lifetime';
import type { Prepared, Value } from './local-format';
import {
  flushWriters,
  hasWriters,
  type UnsavedChanges,
  writersChanged,
} from './local-writer';
import type { Options } from './plugin';
import { notify, ui } from './ui';

type Plugin = { id: string; name: string };
type Hold = { plugin: Plugin; label: string };
export type ViewHold = Disposable & { readonly active: boolean };
export type BlockView = (approve: (closing?: boolean) => boolean) => () => void;
/** What the desktop app needs to know before it closes this page. */
export type PageWork = {
  /** What the user would lose, to show in a question. */
  plugins: string[];
  /** Whether to call `__flushPluginWriters` before it closes. */
  flush: boolean;
};

const maxLabel = 200;
/** Closing can wait for other tabs and for the user's answer. */
const closingMs = 60_000;

/** Work of plugins that would be lost with the page. */
export class UnsavedWork {
  private readonly holds = new Set<Hold>();
  private readonly changed = new Signal<void>();
  private guarded = false;
  private leaving = false;

  /** The guard must not blame plugins when the page goes away from here. */
  constructor(private readonly guard?: BootGuard) {}

  /** Keep the page from closing without a question, until `release` runs. */
  hold(plugin: Plugin, label: string) {
    const hold = { plugin, label: label.trim().slice(0, maxLabel) };
    this.holds.add(hold);
    this.update();
    return () => {
      if (this.holds.delete(hold)) {
        this.update();
      }
    };
  }

  /** A pane change asks only about that pane. Window close still sees all holds. */
  holdView(plugin: Plugin, label: string, block: BlockView): ViewHold {
    const name = label.trim().slice(0, maxLabel);
    const release = this.hold(plugin, name);
    let active = true;
    let unblock: (() => void) | undefined;
    const dispose = () => {
      if (!active) return;
      active = false;
      release();
      unblock?.();
    };
    try {
      unblock = block(closing => {
        if (!active || !this.ask([plugin.name + ': ' + name])) return false;
        // A later pane can veto closing the whole group. Only release the
        // marker when this pane actually unmounts in that case.
        if (!closing) dispose();
        return true;
      });
    } catch (error) {
      dispose();
      throw error;
    }
    return {
      get active() {
        return active;
      },
      dispose,
    };
  }

  /** What these plugins, or all of them, would lose. */
  labels(plugins?: readonly string[]) {
    return [...this.holds]
      .filter(({ plugin }) => !plugins || plugins.includes(plugin.id))
      .map(({ plugin, label }) => `${plugin.name}: ${label}`);
  }

  /** Ask before work of these plugins, or of all of them, is lost. */
  confirmDiscard(plugins?: readonly string[]) {
    return this.ask(this.labels(plugins));
  }

  private ask(labels: string[]) {
    return (
      !labels.length ||
      confirm(
        [
          I18n['com.affine.plugins.unsaved.title'](),
          I18n['com.affine.plugins.unsaved.message'](),
          ...labels,
        ].join('\n')
      )
    );
  }

  /**
   * Save what plugins have not committed yet and load the page again. Resolves
   * to false if the user wants to keep unsaved work instead.
   */
  async reload() {
    await flushWriters();
    if (!this.confirmDiscard()) {
      return false;
    }
    await this.guard?.leave();
    // The browser would repeat the question. It can still ask about other
    // unsaved work, and then the page stays.
    this.leaving = true;
    setTimeout(() => {
      this.leaving = false;
    }, 1000);
    location.reload();
    return true;
  }

  /**
   * Closing a desktop window raises no event in the page, so the main process
   * asks the user and calls the global function that this adds.
   */
  connectDesktop(send: (work: PageWork) => void) {
    const { guard } = this;
    const report = () =>
      send({
        plugins: this.labels(),
        flush: hasWriters() || !!guard?.isStarting,
      });
    Object.assign(globalThis, {
      async __flushPluginWriters() {
        // A page that is frozen cannot do this, and its plugins stay marked.
        await Promise.all([guard?.leave(closingMs), flushWriters()]);
      },
    });
    const offHolds = this.changed.subscribe(report);
    const offWriters = writersChanged.subscribe(report);
    const offGuard = guard?.changed.subscribe(report);
    report();
    return () => {
      offHolds();
      offWriters();
      offGuard?.();
    };
  }

  private readonly warn = (event: BeforeUnloadEvent) => {
    if (!this.leaving) {
      event.preventDefault();
      event.returnValue = true;
    }
  };

  private update() {
    const needed = this.holds.size > 0;
    if (needed !== this.guarded && typeof window !== 'undefined') {
      this.guarded = needed;
      // A permanent listener would keep pages out of the browser's cache.
      if (needed) {
        window.addEventListener('beforeunload', this.warn);
      } else {
        window.removeEventListener('beforeunload', this.warn);
      }
    }
    this.changed.emit();
  }
}

function plain(value: Value) {
  if (!(value instanceof ArrayBuffer)) {
    return value;
  }
  const bytes = new Uint8Array(value);
  const parts: string[] = [];
  // Whole groups of three bytes, so that the parts join to valid Base64.
  for (let start = 0; start < bytes.length; start += 0x6000) {
    parts.push(
      btoa(String.fromCharCode(...bytes.subarray(start, start + 0x6000)))
    );
  }
  return { base64: parts.join('') };
}

export function unsavedFile(
  plugin: Plugin,
  collection: string,
  changes: readonly Prepared[]
) {
  const contents = {
    plugin: plugin.id,
    collection,
    changes: changes.map(({ key, value }) =>
      value === undefined ? { key, delete: true } : { key, value: plain(value) }
    ),
  };
  return new Blob([JSON.stringify(contents)], { type: 'application/json' });
}

/**
 * Tell the user that local changes of a plugin could not be saved. The plugin
 * may have stopped, so the host keeps them until they are saved or given up.
 */
export function offerUnsavedChanges(
  work: UnsavedWork,
  plugin: Plugin,
  { collection, current, retry, discard }: UnsavedChanges,
  nativeSave?: Options['nativeSave']
): Disposable {
  const lifetime = new Lifetime();
  const { name } = plugin;
  const message = I18n['com.affine.plugins.unsaved.failed']({ name });
  if (!current().length) {
    return notify(message, { kind: 'error', durationMs: null });
  }
  let panel: Disposable | undefined;
  /** What the last file has that the user may have stored. */
  let inFile: Set<Prepared> | undefined;
  lifetime.add(work.hold(plugin, I18n['com.affine.plugins.unsaved.changes']()));
  lifetime.add(() => panel?.dispose());

  function remind() {
    // Without an answer the changes stay. The host tries again when it next
    // flushes writers, and otherwise asks before the page closes.
    const notice = notify(message, {
      kind: 'error',
      durationMs: null,
      action: {
        label: I18n['com.affine.plugins.unsaved.options'](),
        run: choose,
      },
    });
    lifetime.add(notice.dispose);
  }

  /**
   * Give the changes up. More of them can have failed since the file was made,
   * for example because its save dialog hid the page. Then this keeps them all,
   * so that the next file is complete, and returns what to tell the user.
   */
  function giveUp() {
    const saved = inFile;
    inFile = undefined;
    if (saved && !current().every(change => saved.has(change))) {
      return I18n['com.affine.plugins.unsaved.newer']();
    }
    discard();
    return '';
  }

  function choose() {
    panel = ui(lifetime).openPanel(message, (body, self) => {
      const text = document.createElement('p');
      text.dir = 'auto';
      text.textContent = I18n['com.affine.plugins.unsaved.help']();
      const status = document.createElement('p');
      status.setAttribute('role', 'status');
      const footer = document.createElement('div');
      footer.className = 'ext-footer';
      const button = (label: string, run: () => Promise<unknown>) => {
        const element = document.createElement('button');
        element.type = 'button';
        element.className = 'ext-button';
        element.textContent = label;
        element.onclick = () => {
          const buttons = footer.querySelectorAll('button');
          buttons.forEach(item => (item.disabled = true));
          status.textContent = '';
          run()
            .catch(error => {
              status.textContent = errorText(error);
            })
            .finally(() => buttons.forEach(item => (item.disabled = false)));
        };
        return element;
      };
      const again = button(I18n['com.affine.plugins.unsaved.retry'](), retry);
      again.className = 'ext-accept';
      footer.append(
        button(I18n['com.affine.plugins.unsaved.discard'](), async () => {
          status.textContent = giveUp();
        }),
        button(I18n['com.affine.plugins.unsaved.file'](), async () => {
          // The download can outlast this panel.
          const { files } = platformFiles(new Lifetime(), nativeSave);
          const changes = current();
          const result = await files.save(
            `${name} – ${collection.slice(0, 80)}.json`,
            unsavedFile(plugin, collection, changes)
          );
          if (result !== 'cancelled') {
            inFile = new Set(changes);
          }
          // Nobody can tell whether a download or a shared copy was stored.
          // The user can check it and then discard the changes.
          if (result === 'saved') {
            status.textContent = giveUp();
          }
        }),
        again
      );
      body.append(text, status, footer);
      self.signal.addEventListener('abort', () => {
        // Closing the panel decides nothing.
        if (!lifetime.disposed) {
          remind();
        }
      });
      return { dispose() {} };
    });
  }

  remind();
  return lifetime;
}
