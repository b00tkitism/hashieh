import { PluginError } from './errors';
import { type Disposable, invoke, type Lifetime } from './lifetime';

type Action = {
  label: string;
  disabled?: boolean;
  detail?: string;
  onClick(): unknown;
};

/** Lists stay fast with any number of items: more are added on request. */
export const pageSize = 100;

const css = `
.ext-toolbar,.ext-menu,.ext-picker,.ext-layout {
  box-sizing:border-box; min-inline-size:0; max-inline-size:100%;
  font:inherit; color:inherit; overflow-wrap:anywhere;
}
.ext-layout { display:grid; gap:12px; grid-template-columns:repeat(auto-fit,minmax(min(100%,var(--ext-column)),1fr)) }
.ext-layout > * { min-inline-size:0 }
.ext-toolbar { display:flex; flex-wrap:wrap; gap:4px; align-items:center }
.ext-menu { position:fixed; inset:auto; margin:0; padding:4px; z-index:1000;
  background:var(--affine-v2-dialog-background-primary,Canvas); color:var(--affine-v2-text-primary,CanvasText);
  border:1px solid var(--affine-v2-layer-insideBorder-border,#8884); border-radius:10px;
  box-shadow:var(--affine-menu-shadow,0 8px 32px #0002);
  inline-size:max-content; max-inline-size:calc(100vw - 16px); max-block-size:min(50dvh,360px);
  overflow:auto; overscroll-behavior:contain }
.ext-picker [role=listbox] { max-block-size:min(40dvh,320px); overflow:auto; overscroll-behavior:contain; margin-block-start:6px }
:is(.ext-toolbar,.ext-menu) > button,.ext-picker [role=option],.ext-menu-trigger {
  box-sizing:border-box; min-inline-size:0; max-inline-size:100%; min-block-size:34px;
  border:0; color:inherit; font:inherit; background:none; padding:6px 10px; text-align:start;
  white-space:normal; overflow-wrap:anywhere; cursor:pointer; border-radius:6px }
.ext-menu-trigger::after { content:''; display:inline-block; inline-size:6px; block-size:6px;
  border-inline-end:1.5px solid; border-block-end:1.5px solid; transform:translateY(-3px) rotate(45deg); margin-inline-start:10px }
.ext-menu-trigger:dir(rtl)::after { transform:translateY(-3px) rotate(-45deg) }
.ext-menu > button,.ext-picker [role=option] { display:block; inline-size:100% }
:is(.ext-toolbar,.ext-menu,.ext-picker) small { display:block; color:var(--affine-v2-text-secondary,GrayText); font-size:.88em }
:is(.ext-toolbar,.ext-menu) > button:disabled,.ext-picker [aria-disabled=true] { opacity:.55; cursor:default }
:is(.ext-toolbar,.ext-menu) > button:enabled:hover,.ext-menu-trigger:hover,
.ext-picker [role=option]:hover,.ext-picker [aria-selected=true] { background:var(--affine-v2-layer-background-hoverOverlay,#8882) }
:is(.ext-toolbar,.ext-menu) > button:focus-visible,.ext-menu-trigger:focus-visible,.ext-picker [aria-selected=true] {
  outline:2px solid var(--affine-v2-button-primary,#1e96eb); outline-offset:-2px }
.ext-picker > input { box-sizing:border-box; inline-size:100%; font:inherit; color:inherit;
  background:var(--affine-v2-input-background,Canvas); border:1px solid var(--affine-v2-layer-insideBorder-border,#8884); border-radius:7px; padding:8px 10px }
.ext-picker [role=status]:not(:empty) { padding:12px; text-align:center; color:var(--affine-v2-text-secondary,GrayText) }
@media(pointer:coarse) {
  :is(.ext-toolbar,.ext-menu) > button,.ext-menu-trigger,.ext-picker [role=option] { min-block-size:44px }
  .ext-picker > input { font-size:16px }
}`;

function consume(event: KeyboardEvent) {
  event.preventDefault();
  event.stopPropagation();
}

function validate(label: string, actions: Action[]) {
  if (
    !label.trim() ||
    actions.some(a => !a.label.trim() || typeof a.onClick !== 'function')
  ) {
    throw new PluginError(
      'invalid',
      'Controls require an accessible label and an action'
    );
  }
}

function describe(item: HTMLElement, action: Action) {
  const label = document.createElement('bdi');
  label.textContent = action.label;
  item.append(label);
  if (action.detail) {
    const detail = document.createElement('small');
    detail.dir = 'auto';
    detail.textContent = action.detail;
    item.append(detail);
  }
}

export function nativeControls(lifetime: Lifetime) {
  let style: HTMLStyleElement | undefined;
  function prepare() {
    lifetime.assertActive();
    if (!style) {
      style = document.createElement('style');
      style.textContent = css;
      document.head.append(style);
      lifetime.add(() => style?.remove(), 'host:style');
    }
  }
  function run(action: Action) {
    if (!lifetime.disposed && !action.disabled) {
      invoke(() => action.onClick(), 'Control action failed');
    }
  }

  function group(
    label: string,
    actions: Action[],
    menu: true
  ): HTMLButtonElement;
  function group(label: string, actions: Action[], menu: false): HTMLDivElement;
  function group(label: string, actions: Action[], menu: boolean) {
    prepare();
    validate(label, actions);
    const root = document.createElement('div');
    root.className = menu ? 'ext-menu' : 'ext-toolbar';
    root.setAttribute('role', menu ? 'menu' : 'toolbar');
    root.setAttribute('aria-label', label);
    const buttons = actions
      .map(action => {
        const item = document.createElement('button');
        item.type = 'button';
        if (menu) {
          item.setAttribute('role', 'menuitem');
        }
        item.disabled = !!action.disabled;
        describe(item, action);
        item.onclick = () => {
          close(true);
          run(action);
        };
        root.append(item);
        return item;
      })
      .filter(button => !button.disabled);
    const rove = (active: HTMLButtonElement) => {
      for (const button of buttons) {
        button.tabIndex = button === active ? 0 : -1;
      }
    };
    for (const button of buttons) {
      button.onfocus = () => rove(button);
    }
    if (buttons.length) {
      rove(buttons[0]);
    }
    const trigger = document.createElement('button');
    let open: Disposable | undefined;
    function close(restore: boolean) {
      if (open) {
        open.dispose();
        if (restore && trigger.isConnected) {
          trigger.focus();
        }
      }
    }
    root.onkeydown = event => {
      if (
        event.isComposing ||
        (event.repeat && event.key === 'Escape') ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        !buttons.length
      ) {
        return;
      }
      const index = buttons.indexOf(
        document.activeElement as HTMLButtonElement
      );
      const rtl = !menu && getComputedStyle(root).direction === 'rtl';
      let next;
      switch (event.key) {
        case 'Home':
          next = 0;
          break;
        case 'End':
          next = buttons.length - 1;
          break;
        case menu ? 'ArrowDown' : rtl ? 'ArrowLeft' : 'ArrowRight':
          next = (index + 1) % buttons.length;
          break;
        case menu ? 'ArrowUp' : rtl ? 'ArrowRight' : 'ArrowLeft':
          next = (index + buttons.length - 1) % buttons.length;
          break;
        case 'Escape':
          if (open) {
            consume(event);
            close(true);
          }
          return;
        case 'Tab':
          close(true);
          return;
        default:
          return;
      }
      consume(event);
      buttons[next].focus();
    };
    if (!menu) {
      return root;
    }
    trigger.type = 'button';
    trigger.className = 'ext-menu-trigger';
    trigger.textContent = label;
    trigger.disabled = !buttons.length;
    trigger.setAttribute('aria-haspopup', 'menu');
    trigger.setAttribute('aria-expanded', 'false');
    root.id = 'menu-' + crypto.randomUUID();
    function show(last = false) {
      if (
        open ||
        lifetime.disposed ||
        !trigger.isConnected ||
        trigger.disabled
      ) {
        return;
      }
      const position = () => {
        if (!trigger.isConnected) {
          close(false);
          return;
        }
        const anchor = trigger.getBoundingClientRect();
        const size = root.getBoundingClientRect();
        const rtl = getComputedStyle(trigger).direction === 'rtl';
        const left = rtl ? anchor.right - size.width : anchor.left;
        const top =
          anchor.bottom + size.height + 12 > window.innerHeight
            ? anchor.top - size.height - 4
            : anchor.bottom + 4;
        root.style.left = `${Math.max(8, Math.min(left, window.innerWidth - size.width - 8))}px`;
        root.style.top = `${Math.max(8, Math.min(top, window.innerHeight - size.height - 8))}px`;
      };
      const outside = (e: Event) => {
        if (
          !e.composedPath().includes(root) &&
          !e.composedPath().includes(trigger)
        ) {
          close(false);
        }
      };
      const owner = trigger.closest('dialog');
      const dismiss = () => close(false);
      const observer = new MutationObserver(() => {
        if (!trigger.isConnected || !root.isConnected) {
          dismiss();
        }
      });
      observer.observe(document, { childList: true, subtree: true });
      owner?.addEventListener('close', dismiss);
      document.addEventListener('pointerdown', outside, true);
      document.addEventListener('focusin', outside, true);
      window.addEventListener('resize', position);
      document.addEventListener('scroll', position, true);
      open = lifetime.add(() => {
        open = undefined;
        observer.disconnect();
        owner?.removeEventListener('close', dismiss);
        document.removeEventListener('pointerdown', outside, true);
        document.removeEventListener('focusin', outside, true);
        window.removeEventListener('resize', position);
        document.removeEventListener('scroll', position, true);
        root.remove();
        trigger.setAttribute('aria-expanded', 'false');
        trigger.removeAttribute('aria-controls');
      }, 'menu');
      trigger.setAttribute('aria-expanded', 'true');
      trigger.setAttribute('aria-controls', root.id);
      (owner ?? document.body).append(root);
      if (typeof root.showPopover === 'function') {
        root.popover = 'manual';
        root.showPopover();
      }
      position();
      buttons[last ? buttons.length - 1 : 0].focus();
    }
    trigger.onclick = () => (open ? close(true) : show());
    trigger.onkeydown = event => {
      if (!event.isComposing && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
        consume(event);
        show(event.key === 'ArrowUp');
      }
    };
    return trigger;
  }

  return {
    toolbar: (label: string, actions: Action[]) => group(label, actions, false),
    menu: (label: string, actions: Action[]) => group(label, actions, true),
    layout(children: HTMLElement[], options: { minColumnWidth?: number } = {}) {
      prepare();
      const width = options.minColumnWidth ?? 240;
      if (!Number.isFinite(width) || width <= 0) {
        throw new PluginError('invalid', 'Invalid column width');
      }
      const root = document.createElement('div');
      root.className = 'ext-layout';
      root.style.setProperty('--ext-column', `${width}px`);
      root.append(...children);
      return root;
    },
    searchableList(label: string, actions: Action[], empty: string) {
      prepare();
      validate(label, actions);
      const root = document.createElement('div');
      root.className = 'ext-picker';
      const input = document.createElement('input');
      input.dir = 'auto';
      input.placeholder = label;
      input.autocomplete = 'off';
      input.setAttribute('role', 'combobox');
      input.setAttribute('aria-autocomplete', 'list');
      input.setAttribute('aria-label', label);
      const list = document.createElement('div');
      list.id = 'list-' + crypto.randomUUID();
      list.setAttribute('role', 'listbox');
      list.setAttribute('aria-label', label);
      input.setAttribute('aria-controls', list.id);
      const status = document.createElement('div');
      status.setAttribute('role', 'status');
      root.append(input, list, status);
      let options: HTMLElement[] = [];
      let active = -1;
      let matches = actions;
      function select(index: number) {
        options[active]?.setAttribute('aria-selected', 'false');
        active = index;
        const item = options[active];
        if (item) {
          item.setAttribute('aria-selected', 'true');
          input.setAttribute('aria-activedescendant', item.id);
          if (document.activeElement === input) {
            item.scrollIntoView?.({ block: 'nearest' });
          }
        } else {
          input.removeAttribute('aria-activedescendant');
        }
      }
      function render() {
        const query = input.value.trim().toLocaleLowerCase();
        matches = actions.filter(action =>
          `${action.label} ${action.detail ?? ''}`
            .toLocaleLowerCase()
            .includes(query)
        );
        list.replaceChildren();
        options = [];
        more();
        select(options.length ? 0 : -1);
      }
      // Render a page at a time. Reaching its end adds the next one.
      function more() {
        const from = list.childElementCount;
        for (const action of matches.slice(from, from + pageSize)) {
          const item = document.createElement('div');
          item.setAttribute('role', 'option');
          item.id = `${list.id}-${list.childElementCount}`;
          describe(item, action);
          if (action.disabled) {
            item.setAttribute('aria-disabled', 'true');
          } else {
            const index = options.push(item) - 1;
            item.onclick = () => {
              input.focus();
              select(index);
              run(action);
            };
          }
          list.append(item);
        }
        list.hidden = !list.childElementCount;
        input.setAttribute('aria-expanded', String(!list.hidden));
        const shown = list.childElementCount;
        status.textContent = list.hidden
          ? empty
          : shown < matches.length
            ? `${shown.toLocaleString()} / ${matches.length.toLocaleString()}`
            : '';
      }
      list.onscroll = () => {
        if (
          list.childElementCount < matches.length &&
          list.scrollTop + list.clientHeight * 2 > list.scrollHeight
        ) {
          more();
        }
      };
      input.oninput = render;
      input.onkeydown = event => {
        if (
          event.isComposing ||
          (event.repeat && event.key === 'Escape') ||
          event.ctrlKey ||
          event.altKey ||
          event.metaKey
        ) {
          return;
        }
        if (event.key === 'Escape' && input.value) {
          consume(event);
          input.value = '';
          render();
        } else if (event.key === 'Enter') {
          consume(event);
          if (!event.repeat) {
            options[active]?.click();
          }
        } else if (
          options.length &&
          ['ArrowDown', 'ArrowUp'].includes(event.key)
        ) {
          consume(event);
          const delta = event.key === 'ArrowDown' ? 1 : -1;
          while (
            delta > 0 &&
            active === options.length - 1 &&
            list.childElementCount < matches.length
          ) {
            more();
          }
          select((active + delta + options.length) % options.length);
        }
      };
      render();
      return root;
    },
  };
}
