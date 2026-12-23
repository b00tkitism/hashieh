import { I18n } from '@affine/i18n';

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
/** What the desktop app needs to know before it closes this page. */
export type PageWork = {
  /** What the user would lose, to show in a question. */
  plugins: string[];
  /** Whether to call flushWriters() first. */
  flush: boolean;
};

const maxLabel = 200;

/** Work of plugins that would be lost with the page. */
export class UnsavedWork {
  private readonly holds = new Set<Hold>();
  private readonly changed = new Signal<void>();
  private guarded = false;
  private leaving = false;

  /** `leave` hears that the page is about to be loaded again. */
  constructor(private readonly leave?: () => void) {}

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

  /** What these plugins, or all of them, would lose. */
  labels(plugins?: readonly string[]) {
    return [...this.holds]
      .filter(({ plugin }) => !plugins || plugins.includes(plugin.id))
      .map(({ plugin, label }) => `${plugin.name}: ${label}`);
  }

  /** Ask before work of these plugins, or of all of them, is lost. */
  confirmDiscard(plugins?: readonly string[]) {
    const labels = this.labels(plugins);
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
    // The browser would repeat the question. It can still ask about other
    // unsaved work, and then the page stays.
    this.leaving = true;
    setTimeout(() => {
      this.leaving = false;
    }, 1000);
    this.leave?.();
    location.reload();
    return true;
  }

  /**
   * Closing a desktop window raises no event in the page, so the main process
   * asks the user and calls the global function that this adds.
   */
  connectDesktop(send: (work: PageWork) => void) {
    const report = () => send({ plugins: this.labels(), flush: hasWriters() });
    Object.assign(globalThis, { __flushPluginWriters: flushWriters });
    const offHolds = this.changed.subscribe(report);
    const offWriters = writersChanged.subscribe(report);
    report();
    return () => {
      offHolds();
      offWriters();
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
        button(I18n['com.affine.plugins.unsaved.discard'](), async () =>
          discard()
        ),
        button(I18n['com.affine.plugins.unsaved.file'](), async () => {
          // The download can outlast this panel.
          const { files } = platformFiles(new Lifetime(), nativeSave);
          const result = await files.save(
            `${name} – ${collection.slice(0, 80)}.json`,
            unsavedFile(plugin, collection, current())
          );
          // Nobody can tell whether a download or a shared copy was stored.
          // The user can check it and then discard the changes.
          if (result === 'saved') {
            discard();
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
