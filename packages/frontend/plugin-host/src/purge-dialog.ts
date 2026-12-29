import { I18n } from '@affine/i18n';

import { errorText } from './errors';
import type { Host } from './host';
import { Lifetime } from './lifetime';
import type { PluginData } from './purge';
import { ui } from './ui';

/** Titles of notes that could not be checked, before "and 12 more". */
const mostTitles = 20;

const style = `
.ext-purge { display: grid; gap: 14px; grid-template-columns: minmax(0, 1fr); overflow-wrap: anywhere }
.ext-purge :is(p, dl, dd, ul) { margin: 0 }
.ext-purge ul { padding-inline-start: 18px }
.ext-purge dl { display: grid; grid-template-columns: 1fr max-content; gap: 6px 12px }
.ext-purge dt { color: var(--ext-muted) }
.ext-purge label { display: grid; gap: 6px }
.ext-purge [hidden] { display: none }
.ext-purge .ext-purge-warning { color: var(--affine-v2-status-error, #c64a4a) }
`;

function element<K extends keyof HTMLElementTagNameMap>(name: K, text = '') {
  const node = document.createElement(name);
  node.textContent = text;
  return node;
}

function size(bytes: number) {
  const units = ['byte', 'kilobyte', 'megabyte', 'gigabyte'];
  const power = Math.min(
    Math.floor(Math.log(Math.max(bytes, 1)) / Math.log(1000)),
    units.length - 1
  );
  return new Intl.NumberFormat(I18n.language, {
    style: 'unit',
    unit: units[power],
    // The short form of "17 bytes" is "17 byte".
    unitDisplay: power ? 'short' : 'long',
    maximumFractionDigits: 1,
  }).format(bytes / 1000 ** power);
}

function facts(data: PluginData) {
  const number = new Intl.NumberFormat(I18n.language);
  const list = element('dl');
  const add = (label: string, count: number, detail = '') => {
    if (count) {
      const value = element('dd', number.format(count) + detail);
      list.append(element('dt', label), value);
    }
  };
  add(I18n['com.affine.plugins.data.shared'](), data.shared);
  add(I18n['com.affine.plugins.data.settings'](), data.settings);
  add(I18n['com.affine.plugins.data.own'](), data.own);
  add(I18n['com.affine.plugins.data.records'](), data.records);
  add(I18n['com.affine.plugins.data.notes'](), data.notes);
  add(
    I18n['com.affine.plugins.data.files'](),
    data.files,
    data.fileBytes ? ` (${size(data.fileBytes)})` : ''
  );
  list.append(
    element('dt', I18n['com.affine.plugins.data.size']()),
    element('dd', size(data.bytes))
  );
  return list;
}

function reasonText(reason: PluginData['left'][number]['reason']) {
  switch (reason) {
    case 'missing':
      return I18n['com.affine.plugins.data.left.missing']();
    case 'denied':
      return I18n['com.affine.plugins.data.left.denied']();
    case 'failed':
      return I18n['com.affine.plugins.data.left.failed']();
  }
}

function leftNotes(host: Host, left: PluginData['left']) {
  const { meta } = host.binding.require().docCollection;
  const list = element('ul');
  for (const { id, reason } of left.slice(0, mostTitles)) {
    const item = element('li');
    const title = element(
      'bdi',
      meta?.getDocMeta(id)?.title || I18n.Untitled()
    );
    item.append(title, ` (${reasonText(reason)})`);
    list.append(item);
  }
  if (left.length > mostTitles) {
    list.append(
      element(
        'li',
        I18n['com.affine.plugins.data.left.more']({
          count: String(left.length - mostTitles),
        })
      )
    );
  }
  return [element('p', I18n['com.affine.plugins.data.left']()), list];
}

function problemText(error: unknown) {
  switch ((error as { code?: unknown } | undefined)?.code) {
    case 'read_only':
    case 'permission_denied':
      return I18n['com.affine.plugins.data.owners']();
    case 'offline':
      return I18n['com.affine.plugins.data.offline']();
    default:
      return errorText(error);
  }
}

const isEmpty = ({ shared, settings, own, notes, files }: PluginData) =>
  !(shared || settings || own || notes || files);

/**
 * Show what a plugin keeps in the open workspace, and delete it once the user
 * has typed the plugin's name.
 */
export function openPluginData(host: Host, id: string, name: string) {
  const lifetime = new Lifetime();
  const { signal } = lifetime;
  const { session } = host.binding;
  if (session.aborted) return;
  session.addEventListener('abort', () => lifetime.dispose(), {
    once: true,
    signal,
  });
  ui(lifetime).openPanel(
    I18n['com.affine.plugins.data.title']({ name }),
    body => {
      const form = element('form');
      form.className = 'ext-purge';
      const status = element('p');
      status.setAttribute('role', 'status');
      const content = element('div');
      content.className = 'ext-purge';
      const question = element('label');
      question.hidden = true;
      const field = element('input');
      field.className = 'ext-field';
      field.autocomplete = 'off';
      field.spellcheck = false;
      field.dir = 'auto';
      question.append(
        element('span', I18n['com.affine.plugins.data.confirm']({ name })),
        field
      );
      const footer = element('div');
      footer.className = 'ext-footer';
      const cancel = element('button', I18n.Cancel());
      cancel.type = 'button';
      cancel.autofocus = true;
      cancel.onclick = () => lifetime.dispose();
      const accept = element(
        'button',
        I18n['com.affine.plugins.data.delete']()
      );
      accept.type = 'submit';
      accept.className = 'ext-accept ext-danger';
      accept.hidden = true;
      footer.append(cancel, accept);
      form.append(element('style', style), status, content, question, footer);
      body.append(form);

      let busy = true;
      const update = () => {
        accept.disabled =
          busy ||
          field.value.trim().toLowerCase() !== name.trim().toLowerCase();
        field.disabled = busy;
      };
      field.oninput = update;

      const run = async (remove: boolean) => {
        busy = true;
        update();
        try {
          signal.throwIfAborted();
          const data = await host.pluginData(id, {
            remove,
            signal,
            onWaiting() {
              status.textContent = I18n['com.affine.plugins.data.waiting']();
            },
            onProgress(done, total) {
              const progress = { done: String(done), total: String(total) };
              status.textContent = remove
                ? I18n['com.affine.plugins.data.deleting'](progress)
                : I18n['com.affine.plugins.data.checking'](progress);
            },
          });
          signal.throwIfAborted();
          const left = data.left.length ? leftNotes(host, data.left) : [];
          const show = !remove && !isEmpty(data);
          if (remove) {
            status.textContent = I18n['com.affine.plugins.data.deleted']({
              name,
            });
            // Such as the list of plugins that left something.
            host.update();
          } else {
            status.textContent = show
              ? ''
              : I18n['com.affine.plugins.data.none']();
          }
          const warning = element(
            'p',
            I18n['com.affine.plugins.data.warning']()
          );
          warning.className = 'ext-purge-warning';
          content.replaceChildren(
            ...(show ? [facts(data), warning] : []),
            ...(show && data.files
              ? [element('p', I18n['com.affine.plugins.data.files-stay']())]
              : []),
            ...left
          );
          question.hidden = accept.hidden = !show;
          if (!show) {
            cancel.textContent = I18n['com.affine.plugins.close']();
            cancel.focus();
          }
        } catch (error) {
          if (!signal.aborted) {
            status.textContent = problemText(error);
          }
        } finally {
          busy = false;
          update();
        }
      };
      form.onsubmit = event => {
        event.preventDefault();
        if (!signal.aborted && !accept.disabled && !accept.hidden) {
          run(true).catch(console.error);
        }
      };
      run(false).catch(console.error);
      return { dispose: () => lifetime.dispose() };
    }
  );
}
