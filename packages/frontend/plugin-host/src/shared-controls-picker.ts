import { I18n } from '@affine/i18n';

import { PluginError } from './errors';
import { Lifetime } from './lifetime';
import type { ControlSelection } from './shared-controls';
import { ui } from './ui';

type Item = { id: string; label: string };
export type ControlPage = {
  items: Item[];
  nextAfter?: string;
  signal?: AbortSignal;
  validate?: () => void;
  dispose?: () => void;
};
type Picker = {
  member: boolean;
  owner: { name: string; id: string };
  signal: AbortSignal;
  load: (
    query: string,
    after: string | undefined,
    signal: AbortSignal
  ) => Promise<ControlPage>;
  resolve: (id: string, signal: AbortSignal) => Promise<ControlSelection>;
};

const stale = () => new PluginError('stale', 'Choose again');
function button(name: string, press: () => void) {
  const node = document.createElement('button');
  node.type = 'button';
  node.className = 'ext-button';
  node.style.cssText =
    'min-block-size:44px;min-inline-size:44px;height:auto;white-space:normal;overflow-wrap:anywhere';
  node.textContent = name;
  node.onclick = event => {
    if (
      event.isTrusted &&
      !node.disabled &&
      node.isConnected &&
      node.closest('dialog[open]')
    )
      press();
  };
  return node;
}

/** Use the host's nested modal so the picker also works inside extension
 * dialogs. Body-level portals are inert while an HTML dialog is modal. */
export async function pickTarget({
  member,
  owner,
  signal,
  load,
  resolve,
}: Picker) {
  const lifetime = new Lifetime();
  try {
    return await new Promise<ControlSelection | null>((accept, reject) => {
      const shown = ui(lifetime).openPanel(
        member
          ? I18n['com.affine.plugins.people.title']()
          : I18n['com.affine.plugins.control-pick-note'](),
        (body, panel) => {
          // Reserve the results area before a slow page arrives. Otherwise a
          // row can slide underneath a finger aimed at Cancel on a phone.
          body.style.cssText =
            'display:flex;flex-direction:column;gap:8px;block-size:min(62dvh,520px);overflow:auto;overflow-wrap:anywhere';
          const by = document.createElement('bdi');
          by.textContent =
            owner.name.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ') +
            ' · ' +
            owner.id;
          const filter = document.createElement('input');
          filter.type = 'search';
          filter.autofocus = true;
          filter.autocomplete = 'off';
          filter.dir = 'auto';
          filter.maxLength = 128;
          filter.className = 'ext-field';
          filter.style.cssText =
            'min-block-size:44px;flex-shrink:0;font-size:16px';
          filter.placeholder = member
            ? I18n['com.affine.plugins.people.search']()
            : I18n['com.affine.plugins.control-search-page']();
          filter.setAttribute('aria-label', filter.placeholder);
          const status = document.createElement('div');
          status.setAttribute('role', 'status');
          status.style.minBlockSize = '1.5em';
          const list = document.createElement('div');
          list.style.cssText =
            'display:grid;grid-template-columns:minmax(0,1fr);align-content:start;flex:1 1 0;min-block-size:44px;gap:6px;overflow:auto;overscroll-behavior:contain';
          const footer = document.createElement('div');
          footer.className = 'ext-footer';
          footer.style.flexWrap = 'wrap';
          footer.style.flexShrink = '0';
          const cursors: string[] = [];
          const previous = button(
            I18n['com.affine.plugins.workspace-previous'](),
            () => {
              cursors.pop();
              start();
            }
          );
          const next = button(
            I18n['com.affine.plugins.workspace-next'](),
            () => {
              if (!page?.nextAfter) return;
              cursors.push(page.nextAfter);
              start();
            }
          );
          footer.append(previous, next, button(I18n.Cancel(), panel.dispose));
          body.append(by, filter, status, list, footer);
          const lifetime = AbortSignal.any([panel.signal, signal]);
          let page: ControlPage | undefined;
          let buttons: HTMLButtonElement[] = [];
          let request: AbortController | undefined;
          let timer: ReturnType<typeof setTimeout> | undefined;
          let selecting = false;
          const fail = (error: unknown) => {
            if (!lifetime.aborted) {
              reject(error);
              panel.dispose();
            }
          };
          const invalid = () => fail(stale());
          const release = () => {
            page?.signal?.removeEventListener('abort', invalid);
            page?.dispose?.();
            page = undefined;
            buttons = [];
            list.replaceChildren();
          };
          const select = async (item: Item) => {
            if (!page || selecting || lifetime.aborted) return;
            let value: ControlSelection | undefined;
            try {
              selecting = true;
              filter.disabled = previous.disabled = next.disabled = true;
              for (const child of buttons) child.disabled = true;
              status.textContent = I18n.Loading();
              page.validate?.();
              value = await resolve(item.id, lifetime);
              lifetime.throwIfAborted();
              page.validate?.();
              value.validate?.();
              if (value.id !== item.id || value.label !== item.label)
                throw stale();
              accept(value);
              value = undefined;
              panel.dispose();
            } finally {
              value?.dispose?.();
            }
          };
          const draw = () => {
            if (!page || selecting) return;
            const query = filter.value.trim().toLocaleLowerCase();
            const rows =
              member || !query
                ? page.items
                : page.items.filter(
                    item =>
                      item.label.toLocaleLowerCase().includes(query) ||
                      item.id.toLocaleLowerCase().includes(query)
                  );
            buttons = rows.map(item => {
              const node = button('', () => {
                select(item).catch(fail);
              });
              node.style.cssText +=
                ';display:grid;grid-template-columns:minmax(0,1fr);text-align:start;gap:2px;justify-items:start';
              const name = document.createElement('bdi');
              name.textContent = item.label;
              const key = document.createElement('small');
              key.dir = 'ltr';
              key.textContent = item.id;
              node.append(name, key);
              return node;
            });
            list.replaceChildren(...buttons);
            list.scrollTop = 0;
            status.textContent = buttons.length
              ? ''
              : member
                ? I18n['com.affine.plugins.people.none']()
                : I18n['com.affine.plugins.control-empty-page']();
            previous.disabled = !cursors.length;
            next.disabled = !page.nextAfter;
          };
          function start(delayed = false) {
            if (lifetime.aborted || selecting) return;
            clearTimeout(timer);
            request?.abort();
            request = new AbortController();
            const during = AbortSignal.any([request.signal, lifetime]);
            release();
            previous.disabled = next.disabled = true;
            status.textContent = I18n.Loading();
            filter.focus();
            const refresh = async () => {
              const value = await load(filter.value, cursors.at(-1), during);
              if (during.aborted) {
                value.dispose?.();
                return;
              }
              page = value;
              value.signal?.addEventListener('abort', invalid, { once: true });
              value.signal?.throwIfAborted();
              value.validate?.();
              draw();
            };
            timer = setTimeout(
              () => {
                refresh().catch(error => {
                  if (!during.aborted) fail(error);
                });
              },
              delayed ? 180 : 0
            );
          }
          filter.oninput = () => {
            if (member) {
              cursors.length = 0;
              start(true);
            } else draw();
          };
          filter.onkeydown = event => {
            if (event.isComposing || !event.isTrusted) return;
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              buttons.at(event.key === 'ArrowDown' ? 0 : -1)?.focus();
            }
          };
          list.onkeydown = event => {
            if (
              event.isComposing ||
              !event.isTrusted ||
              !(event.target instanceof HTMLElement)
            )
              return;
            const index = buttons.findIndex(node => node === event.target);
            if (
              index < 0 ||
              !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)
            )
              return;
            event.preventDefault();
            const at =
              event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? buttons.length - 1
                  : index + (event.key === 'ArrowDown' ? 1 : -1);
            (buttons[at] ?? filter).focus();
          };
          start();
          return {
            dispose: () => {
              clearTimeout(timer);
              request?.abort();
              release();
              accept(null);
            },
          };
        },
        { width: 540 }
      );
      signal.addEventListener('abort', shown.dispose, {
        once: true,
        signal: shown.signal,
      });
      if (signal.aborted) shown.dispose();
      else shown.focus();
    });
  } finally {
    lifetime.dispose();
  }
}
