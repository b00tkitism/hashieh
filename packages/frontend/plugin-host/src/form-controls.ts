// The form controls of ctx.ui.controls. They are the browser's own elements, so
// that keys, screen readers and the pickers of phones work as everywhere.
import { installControlStyle } from './control-style';
import { PluginError } from './errors';
import { invoke, type Lifetime } from './lifetime';
import { arrange, checkIcon, consume, drawIcon, modified } from './menus';
import { randomId } from './random-id';

type Choice = {
  value: string;
  label?: string;
  disabled?: boolean;
  group?: string;
};
type Tab = {
  id: string;
  label: string;
  icon?: string;
  disabled?: boolean;
  content: HTMLElement | (() => HTMLElement);
};

const named = (value: unknown) => typeof value === 'string' && !!value.trim();

function invalid(message: string): never {
  throw new PluginError('invalid', message);
}

export function formControls(lifetime: Lifetime) {
  function prepare(label: string) {
    lifetime.assertActive();
    if (!named(label)) {
      invalid('Controls require an accessible label');
    }
    installControlStyle();
  }
  /** Tell the plugin about a change that the user made. */
  function changed<T>(
    node: HTMLElement,
    handler: ((value: T) => unknown) | undefined,
    value: () => T
  ) {
    if (handler) {
      node.addEventListener('change', () => {
        if (!lifetime.disposed) {
          invoke(() => handler(value()), 'Change listener failed');
        }
      });
    }
  }

  function options(choices: readonly (string | Choice)[]) {
    if (!Array.isArray(choices)) {
      invalid('A select needs a list of choices');
    }
    const groups = new Map<string, HTMLOptGroupElement>();
    const nodes: HTMLElement[] = [];
    for (const item of choices as (string | Choice)[]) {
      const choice = typeof item === 'string' ? { value: item } : item;
      if (typeof choice?.value !== 'string') {
        invalid('Each choice needs a value');
      }
      const option = document.createElement('option');
      option.value = choice.value;
      option.textContent = choice.label ?? choice.value;
      option.disabled = !!choice.disabled;
      if (!choice.group) {
        nodes.push(option);
        continue;
      }
      let group = groups.get(choice.group);
      if (!group) {
        group = document.createElement('optgroup');
        group.label = choice.group;
        groups.set(choice.group, group);
        nodes.push(group);
      }
      group.append(option);
    }
    return nodes;
  }

  return {
    select(
      label: string,
      choices: readonly (string | Choice)[],
      settings: { value?: string; onChange?: (value: string) => unknown } = {}
    ) {
      prepare(label);
      const select = document.createElement('select');
      select.className = 'ext-field';
      select.dir = 'auto';
      select.setAttribute('aria-label', label);
      select.append(...options(choices));
      if (settings.value !== undefined) {
        select.value = settings.value;
      }
      changed(select, settings.onChange, () => select.value);
      return Object.assign(select, {
        update(
          choices: readonly (string | Choice)[],
          value: string = select.value
        ) {
          if (lifetime.disposed) {
            return;
          }
          select.replaceChildren(...options(choices));
          select.value = value;
          // A choice that is gone leaves the first one, not an empty field.
          if (select.selectedIndex < 0 && select.options.length) {
            select.selectedIndex = 0;
          }
        },
      });
    },

    checkbox(
      label: string,
      settings: {
        checked?: boolean;
        disabled?: boolean;
        switch?: boolean;
        onChange?: (checked: boolean) => unknown;
      } = {}
    ) {
      prepare(label);
      const row = document.createElement('label');
      row.className = 'ext-check-row';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.className = 'ext-check';
      input.checked = !!settings.checked;
      input.disabled = !!settings.disabled;
      if (settings.switch) {
        input.setAttribute('role', 'switch');
      }
      const text = document.createElement('bdi');
      text.textContent = label;
      row.append(input, text);
      changed(input, settings.onChange, () => input.checked);
      return Object.assign(row, { input });
    },

    date(
      label: string,
      settings: {
        value?: string;
        type?: 'date' | 'datetime-local' | 'time' | 'month';
        min?: string;
        max?: string;
        onChange?: (value: string) => unknown;
      } = {}
    ) {
      prepare(label);
      const type = settings.type ?? 'date';
      if (!['date', 'datetime-local', 'time', 'month'].includes(type)) {
        invalid(`Unknown kind of date ${type}`);
      }
      const input = document.createElement('input');
      input.type = type;
      input.className = 'ext-field';
      input.setAttribute('aria-label', label);
      input.min = settings.min ?? '';
      input.max = settings.max ?? '';
      input.value = settings.value ?? '';
      changed(input, settings.onChange, () => input.value);
      return input;
    },

    progress(label: string, settings: { value?: number; max?: number } = {}) {
      prepare(label);
      const bar = document.createElement('progress');
      bar.className = 'ext-progress';
      bar.setAttribute('aria-label', label);
      function set(value?: number, max = bar.max) {
        if (!Number.isFinite(max) || max <= 0) {
          invalid('The maximum of a progress bar is above zero');
        }
        if (lifetime.disposed) {
          return;
        }
        bar.max = max;
        if (value === undefined) {
          // Without a value the bar shows that something goes on.
          bar.removeAttribute('value');
        } else {
          bar.value = Math.min(max, Math.max(0, value || 0));
        }
      }
      set(settings.value, settings.max ?? 1);
      return Object.assign(bar, { set });
    },

    tabs(
      label: string,
      tabs: Tab[],
      settings: { selected?: string; onChange?: (id: string) => unknown } = {}
    ) {
      prepare(label);
      const prefix = 'tabs-' + randomId();
      const root = document.createElement('div');
      root.className = 'ext-tabs';
      const strip = document.createElement('div');
      strip.setAttribute('role', 'tablist');
      strip.setAttribute('aria-label', label);
      root.append(strip);
      // Not the document's, which names the host where the tabs are in a shadow
      // root.
      const active = () => (strip.getRootNode() as Document).activeElement;
      type Entry = {
        tab: Tab;
        button: HTMLButtonElement;
        panel: HTMLDivElement;
        built?: boolean;
      };
      const entries = new Map<string, Entry>();
      let order: Entry[] = [];
      let selected = '';
      let count = 0;

      function show(id: string) {
        const entry = entries.get(id);
        if (!entry || entry.tab.disabled) {
          return false;
        }
        selected = id;
        for (const other of order) {
          const on = other === entry;
          other.button.setAttribute('aria-selected', String(on));
          other.button.tabIndex = on ? 0 : -1;
          other.panel.hidden = !on;
        }
        const { content } = entry.tab;
        if (typeof content === 'function' && !entry.built) {
          entry.built = true;
          invoke(() => entry.panel.append(content()), 'Tab content failed');
        }
        return true;
      }
      function choose(id: string) {
        const before = selected;
        if (show(id) && before !== selected && !lifetime.disposed) {
          invoke(() => settings.onChange?.(id), 'Change listener failed');
        }
      }
      function set(tabs: Tab[], wanted = selected) {
        if (
          !Array.isArray(tabs) ||
          !tabs.length ||
          new Set(tabs.map(tab => tab?.id)).size !== tabs.length ||
          tabs.some(
            tab =>
              !named(tab.id) ||
              !named(tab.label) ||
              !(
                typeof tab.content === 'function' ||
                tab.content instanceof HTMLElement
              )
          )
        ) {
          invalid('Each tab needs an ID of its own, a label and its content');
        }
        tabs.forEach(tab => checkIcon(tab.icon));
        const focused = order.findIndex(entry => entry.button === active());
        for (const [id, entry] of entries) {
          if (!tabs.some(tab => tab.id === id)) {
            entry.panel.remove();
            entries.delete(id);
          }
        }
        order = tabs.map(tab => {
          let entry = entries.get(tab.id);
          if (!entry) {
            const number = count++;
            const button = document.createElement('button');
            button.type = 'button';
            button.id = `${prefix}-tab-${number}`;
            button.setAttribute('role', 'tab');
            const panel = document.createElement('div');
            panel.id = `${prefix}-panel-${number}`;
            panel.setAttribute('role', 'tabpanel');
            panel.setAttribute('aria-labelledby', button.id);
            panel.tabIndex = 0;
            panel.hidden = true;
            button.setAttribute('aria-controls', panel.id);
            button.onclick = () => choose(tab.id);
            entry = { tab, button, panel };
            entries.set(tab.id, entry);
            root.append(panel);
          }
          entry.tab = tab;
          const text = document.createElement('bdi');
          text.textContent = tab.label;
          entry.button.replaceChildren(text);
          if (tab.icon) {
            entry.button.prepend(drawIcon(tab.icon));
          }
          entry.button.disabled = !!tab.disabled;
          if (
            tab.content instanceof HTMLElement &&
            tab.content.parentNode !== entry.panel
          ) {
            entry.panel.replaceChildren(tab.content);
          }
          return entry;
        });
        arrange(
          strip,
          order.map(entry => entry.button)
        );
        if (!show(wanted)) {
          const next = order.find(entry => !entry.tab.disabled);
          if (next) {
            show(next.tab.id);
          }
        }
        if (focused >= 0 && !strip.contains(active() ?? null)) {
          entries.get(selected)?.button.focus();
        }
      }
      strip.onkeydown = event => {
        if (modified(event)) {
          return;
        }
        const open = order.filter(entry => !entry.tab.disabled);
        const index = open.findIndex(entry => entry.button === active());
        const rtl = getComputedStyle(root).direction === 'rtl';
        let next;
        switch (event.key) {
          case 'Home':
            next = 0;
            break;
          case 'End':
            next = open.length - 1;
            break;
          case rtl ? 'ArrowLeft' : 'ArrowRight':
            next = (index + 1) % open.length;
            break;
          case rtl ? 'ArrowRight' : 'ArrowLeft':
            next = (index + open.length - 1) % open.length;
            break;
          default:
            return;
        }
        consume(event);
        open[next]?.button.focus();
        if (open[next]) {
          choose(open[next].tab.id);
        }
      };
      set(tabs, settings.selected);
      return Object.defineProperty(
        Object.assign(root, {
          select(id: string) {
            if (!lifetime.disposed) {
              show(id);
            }
          },
          update(tabs: Tab[]) {
            if (!lifetime.disposed) {
              set(tabs);
            }
          },
        }),
        'selected',
        { get: () => selected, enumerable: true }
      ) as HTMLDivElement & {
        readonly selected: string;
        select(id: string): void;
        update(tabs: Tab[]): void;
      };
    },
  };
}
