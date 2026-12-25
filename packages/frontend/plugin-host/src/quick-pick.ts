import { I18n } from '@affine/i18n';

import { pageSize } from './controls';
import { errorText, PluginError } from './errors';
import type { Disposable } from './lifetime';

export type PickItem<T> = {
  label: string;
  detail?: string;
  value: T;
  disabled?: boolean;
};
export type PickSource<T> = (
  query: string,
  signal: AbortSignal
) => Promise<readonly PickItem<T>[]> | readonly PickItem<T>[];
export type PickOptions = {
  title?: string;
  placeholder?: string;
  signal?: AbortSignal;
};

type Row<T> = PickItem<T> & { name: string; text: string };

/** Text after the last " · " of a plain string is shown as its detail. */
function fromString(value: string): PickItem<string> & { name: string } {
  const split = value.lastIndexOf(' · ');
  return split > 0
    ? {
        label: value.slice(0, split),
        detail: value.slice(split + 3),
        value,
        name: value,
      }
    : { label: value, value, name: value };
}

function rows<T>(items: readonly (string | PickItem<T>)[]): Row<T>[] {
  if (!Array.isArray(items)) {
    throw new PluginError('invalid', 'A picker needs a list of items');
  }
  return items.map(item => {
    const row =
      typeof item === 'string'
        ? (fromString(item) as unknown as PickItem<T> & { name: string })
        : {
            ...item,
            name: item.detail ? `${item.label}, ${item.detail}` : item.label,
          };
    if (typeof row.label !== 'string') {
      throw new PluginError('invalid', 'A picker item needs a label');
    }
    return {
      ...row,
      text: `${row.label} ${row.detail ?? ''}\n${row.name}`.toLocaleLowerCase(),
    };
  });
}

export function pickerList<T>(
  el: HTMLElement,
  items: readonly (string | PickItem<T>)[] | PickSource<T>,
  placeholder: string | undefined,
  choose: (value: T) => void
): Disposable {
  const source = typeof items === 'function' ? items : undefined;
  const all = typeof items === 'function' ? [] : rows<T>(items);
  const searchable = !!source || all.length > 5;
  const list = document.createElement('div');
  const status = document.createElement('div');
  const search = document.createElement('input');
  list.className = 'ext-options';
  status.className = 'ext-empty';
  status.setAttribute('role', 'status');
  const buttons = () => [
    ...list.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'),
  ];
  const report = (text: string) => {
    status.textContent = text;
    status.hidden = !text;
  };

  function append(matches: Row<T>[], from: number) {
    const page = matches.slice(from, from + pageSize).map(row => {
      const button = document.createElement('button');
      button.type = 'button';
      button.disabled = !!row.disabled;
      const label = document.createElement('span');
      label.dir = 'auto';
      label.textContent = row.label;
      button.append(label);
      if (row.detail) {
        const detail = document.createElement('small');
        detail.dir = 'auto';
        detail.textContent = row.detail;
        button.append(detail);
        button.setAttribute('aria-label', row.name);
      }
      button.onclick = () => choose(row.value);
      return button;
    });
    list.append(...page);
    const shown = from + page.length;
    if (shown < matches.length) {
      const more = document.createElement('button');
      const count = document.createElement('small');
      more.type = 'button';
      more.className = 'ext-more';
      count.textContent = `${shown.toLocaleString()} / ${matches.length.toLocaleString()}`;
      more.append(
        I18n['com.affine.history.confirm-restore-modal.load-more'](),
        count
      );
      more.onclick = () => {
        more.remove();
        append(matches, shown);
        list.querySelectorAll('button')[shown]?.focus();
      };
      list.append(more);
    }
  }
  function show(matches: Row<T>[]) {
    list.replaceChildren();
    list.scrollTop = 0;
    append(matches, 0);
    report(matches.length ? '' : I18n['com.affine.plugins.no-matches']());
  }

  // Keys that were pressed in the field while the items on the screen no longer
  // answered it. They act on the new ones, unless the user goes on before that.
  let held: string[] = [];
  function useHeld() {
    const visible = buttons();
    let index = -1;
    const keys = held;
    held = [];
    for (const key of visible.length ? keys : []) {
      if (key === 'Enter') {
        visible[Math.max(index, 0)].click();
        return;
      }
      index =
        key === 'ArrowUp'
          ? Math.max(index - 1, -1)
          : (index + 1) % visible.length;
    }
    if (index >= 0) {
      visible[index].focus();
    }
  }

  let request: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function load(from: PickSource<T>) {
    request?.abort();
    const { signal } = (request = new AbortController());
    list.setAttribute('aria-busy', 'true');
    if (!list.childElementCount) {
      report(I18n['com.affine.loading']());
    }
    try {
      const found = rows(await from(search.value.trim(), signal));
      if (!signal.aborted) {
        show(found);
        useHeld();
      }
    } catch (error) {
      if (!signal.aborted) {
        held = [];
        console.error('Picker source failed', error);
        list.replaceChildren();
        report(errorText(error));
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.textContent = I18n.Retry();
        retry.onclick = () => {
          search.focus();
          start();
        };
        status.append(document.createElement('br'), retry);
      }
    } finally {
      if (!signal.aborted) {
        request = undefined;
        list.removeAttribute('aria-busy');
      }
    }
  }

  function start() {
    if (source) {
      load(source).catch(console.error);
    }
  }

  list.onkeydown = event => {
    if (
      event.isComposing ||
      !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)
    ) {
      return;
    }
    const visible = buttons();
    const index = visible.indexOf(event.target as HTMLButtonElement);
    if (index < 0) {
      return;
    }
    event.preventDefault();
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? visible.length - 1
          : index + (event.key === 'ArrowUp' ? -1 : 1);
    if (next < 0 && searchable) {
      search.focus();
    } else {
      visible[(next + visible.length) % visible.length].focus();
    }
  };

  if (searchable) {
    search.type = 'search';
    search.className = 'ext-field';
    search.autofocus = true;
    search.dir = 'auto';
    search.placeholder =
      placeholder ?? I18n['com.affine.plugins.search-options']();
    search.setAttribute(
      'aria-label',
      placeholder ?? I18n['com.affine.plugins.filter-options']()
    );
    search.onblur = () => (held = []);
    search.oninput = () => {
      held = [];
      if (source) {
        // The results on screen no longer answer what is in the field.
        request?.abort();
        list.setAttribute('aria-busy', 'true');
        clearTimeout(timer);
        timer = setTimeout(start, 150);
      } else {
        const term = search.value.trim().toLocaleLowerCase();
        show(all.filter(row => row.text.includes(term)));
      }
    };
    search.onkeydown = event => {
      if (event.isComposing) {
        return;
      }
      const first = buttons().find(
        button => !button.classList.contains('ext-more')
      );
      if (event.key === 'Enter') {
        // A selection may immediately focus another dialog's form. Do
        // not let this keypress submit the newly opened prompt too.
        event.preventDefault();
      }
      if (list.hasAttribute('aria-busy')) {
        // Before the first items, the user cannot mean one of them.
        if (
          held.length
            ? ['Enter', 'ArrowDown', 'ArrowUp'].includes(event.key)
            : ['Enter', 'ArrowDown'].includes(event.key) &&
              (search.value.trim() || first)
        ) {
          event.preventDefault();
          held.push(event.key);
        }
        return;
      }
      if (event.key === 'Enter') {
        first?.click();
      }
      if (event.key === 'ArrowDown' && first) {
        event.preventDefault();
        first.focus();
      }
    };
    el.append(search);
  }
  el.append(list, status);
  if (source) {
    start();
  } else {
    show(all);
    const [first] = buttons();
    if (!searchable && first) {
      first.autofocus = true;
    }
  }
  return {
    dispose() {
      clearTimeout(timer);
      request?.abort();
    },
  };
}
