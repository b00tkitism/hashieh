import { I18n } from '@affine/i18n';

import { PluginError } from './errors';
import { abortable, invoke, type Lifetime } from './lifetime';
import { randomId } from './random-id';
import { ui } from './ui';
import type { WorkspaceInfo } from './workspace';

const tones = {
  neutral: 'var(--hashieh-ext-muted)',
  accent: 'var(--hashieh-ext-accent)',
  success: 'var(--affine-success-color,#178155)',
  warning: 'var(--affine-warning-color,#aa6900)',
  danger: 'var(--hashieh-ext-danger)',
};
type Tone = keyof typeof tones;
type Choice = {
  id: string;
  label: string;
  detail?: string;
  disabled?: boolean;
};
type Options = {
  signal?: AbortSignal;
  disabled?: boolean;
  onChange?: (value: string | null) => unknown;
};

export type ControlSelection = {
  id: string;
  label: string;
  signal?: AbortSignal;
  validate?: () => void;
  dispose?: () => void;
};
export type ControlSource = {
  signal?: AbortSignal;
  resolve: (id: string, signal: AbortSignal) => Promise<ControlSelection>;
  choose: (signal: AbortSignal) => Promise<ControlSelection | null>;
  dispose?: () => void;
};
export type SharedTargets = (
  kind: 'person' | 'relationship',
  ws: WorkspaceInfo
) => ControlSource;

function invalid(): never {
  throw new PluginError(
    'invalid',
    'Expected a named control and valid choices'
  );
}
function text(value: unknown, limit = 256): asserts value is string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > limit ||
    value.includes('\0')
  )
    invalid();
}
function tone(value: Tone) {
  if (typeof value !== 'string' || !Object.hasOwn(tones, value)) invalid();
  return value;
}

function badge(
  lifetime: Lifetime,
  label: string,
  options: { tone?: Tone } = {}
) {
  lifetime.assertActive();
  if (!options || typeof options !== 'object' || Array.isArray(options))
    invalid();
  const node = document.createElement('span');
  node.setAttribute('role', 'status');
  node.setAttribute('aria-atomic', 'true');
  node.style.cssText =
    'display:inline-flex;align-items:center;gap:6px;max-inline-size:100%;box-sizing:border-box;padding:2px 9px;border-radius:20px;border:1px solid var(--hashieh-ext-line);background:var(--hashieh-ext-subtle);color:var(--hashieh-ext-text);font-size:0.875em;line-height:1.55;vertical-align:middle';
  const marker = document.createElement('span');
  marker.setAttribute('aria-hidden', 'true');
  marker.style.cssText =
    'inline-size:0.6em;block-size:0.6em;flex:none;border:1px solid currentColor;border-radius:50%;background:currentColor';
  const value = document.createElement('bdi');
  value.style.overflowWrap = 'anywhere';
  node.append(marker, value);
  let current: Tone = 'neutral';
  function set(name: string, next: Tone = current) {
    if (lifetime.disposed) return;
    text(name);
    current = tone(next);
    marker.style.color = tones[current];
    node.dataset.tone = current;
    value.textContent = name;
  }
  set(label, options.tone);
  return Object.assign(node, { set });
}

function choices(
  lifetime: Lifetime,
  label: string,
  items: readonly Choice[]
): ControlSource {
  if (!Array.isArray(items) || items.length > 2048) invalid();
  const ids = new Map<string, Choice>();
  for (const row of items) {
    if (!row || typeof row !== 'object') invalid();
    const { id, label, detail, disabled } = row as Choice;
    text(id);
    text(label);
    if (detail !== undefined) text(detail, 512);
    if (
      ids.has(id) ||
      (disabled !== undefined && typeof disabled !== 'boolean')
    )
      invalid();
    ids.set(id, { id, label, detail, disabled });
  }
  const resolve = async (id: string) => {
    const row = ids.get(id);
    if (!row || row.disabled)
      throw new PluginError('not_found', 'Choice unavailable');
    return { id, label: row.label };
  };
  return {
    resolve,
    async choose(signal) {
      const result = await ui(lifetime).quickPick(
        [...ids.values()].map(({ id, label, detail, disabled }) => ({
          value: id,
          label,
          detail,
          disabled,
        })),
        { title: label, signal }
      );
      signal.throwIfAborted();
      return result === undefined ? null : resolve(result);
    },
  };
}

function button(label: string) {
  const node = document.createElement('button');
  node.type = 'button';
  node.className = 'ext-button';
  node.style.cssText =
    'min-block-size:44px;min-inline-size:44px;height:auto;white-space:normal;overflow-wrap:anywhere';
  node.textContent = label;
  return node;
}

function control(
  lifetime: Lifetime,
  label: string,
  create: () => ControlSource,
  options: Options = {}
) {
  lifetime.assertActive();
  text(label);
  if (!options || typeof options !== 'object' || Array.isArray(options))
    invalid();
  const { signal, onChange } = options;
  if (
    (signal !== undefined && !(signal instanceof AbortSignal)) ||
    (onChange !== undefined && typeof onChange !== 'function') ||
    (options.disabled !== undefined && typeof options.disabled !== 'boolean')
  )
    invalid();
  signal?.throwIfAborted();
  const changed = onChange
    ? lifetime.timed('control-change', onChange)
    : undefined;
  const root = document.createElement('div');
  root.style.cssText =
    'display:grid;gap:5px;max-inline-size:100%;min-inline-size:0;overflow-wrap:anywhere';
  root.setAttribute('role', 'group');
  const name = document.createElement('bdi');
  name.id = 'control-' + randomId();
  name.textContent = label;
  root.setAttribute('aria-labelledby', name.id);
  const row = document.createElement('div');
  row.style.cssText =
    'display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-inline-size:0';
  const trigger = button('');
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.style.flex = '1 1 124px';
  const value = document.createElement('bdi');
  value.id = 'value-' + randomId();
  trigger.setAttribute('aria-labelledby', name.id + ' ' + value.id);
  trigger.append(value);
  const clear = button(I18n['com.affine.plugins.control-clear']());
  clear.id = 'clear-' + randomId();
  clear.setAttribute('aria-labelledby', clear.id + ' ' + name.id);
  const status = document.createElement('div');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-atomic', 'true');
  row.append(trigger, clear);
  root.append(name, row, status);
  const end = new AbortController();
  const source = create();
  let disabled = options.disabled ?? false;
  let pending: AbortController | undefined;
  let current: ControlSelection | null = null;
  const show = (message = '') => {
    value.textContent = current?.label ?? I18n['com.affine.plugins.choose']();
    trigger.disabled = disabled;
    // Keep an open picker's opener focusable for native dialog dismissal.
    trigger.setAttribute('aria-disabled', String(disabled || !!pending));
    trigger.setAttribute('aria-busy', String(!!pending));
    clear.disabled = disabled || !!pending || !current;
    clear.hidden = !current;
    clear.style.display = current ? '' : 'none';
    status.textContent = message;
  };
  const release = () => {
    const old = current;
    current = null;
    old?.signal?.removeEventListener('abort', expired);
    old?.dispose?.();
  };
  function expired() {
    release();
    show(I18n['com.affine.plugins.control-missing']());
  }
  const update = (next: ControlSelection | null, user: boolean) => {
    const previous = current?.id ?? null;
    release();
    current = next;
    current?.signal?.addEventListener('abort', expired, { once: true });
    const id = current?.id ?? null;
    show();
    if (user && changed && previous !== id)
      invoke(() => changed(id), 'Control change failed');
    return previous !== id;
  };
  const registration = lifetime.add(() => {
    signal?.removeEventListener('abort', stop);
    source.signal?.removeEventListener('abort', stop);
    disabled = true;
    pending?.abort();
    pending = undefined;
    release();
    source.dispose?.();
    trigger.onclick = clear.onclick = null;
    show();
    // Public cancellation listeners must observe the cleared value.
    end.abort();
  }, 'control-picker');
  function stop() {
    registration.dispose();
  }
  const run = async (id?: string | null) => {
    lifetime.assertActive();
    end.signal.throwIfAborted();
    const user = id === undefined;
    if (pending) throw new PluginError('busy', 'A choice is already pending');
    if (user && disabled) return false;
    if (id !== undefined && id !== null) text(id, 512);
    if (id === null) return update(null, false);
    const request = new AbortController();
    const focused = user && root.ownerDocument.activeElement === trigger;
    pending = request;
    show(I18n.Loading());
    const observe =
      user && root.isConnected
        ? new MutationObserver(() => {
            if (!root.isConnected) request.abort();
          })
        : undefined;
    observe?.observe(root.ownerDocument, { childList: true, subtree: true });
    const { signal } = request;
    let selected: ControlSelection | null = null;
    try {
      const task = user ? source.choose(signal) : source.resolve(id, signal);
      // A caller can disable or unmount the control while a freshly
      // authorized row is on its way back from the nested picker.
      task
        .then(row => {
          if (signal.aborted) row?.dispose?.();
        })
        .catch(() => {});
      selected = await abortable(signal, task);
      signal.throwIfAborted();
      if (!selected) {
        pending = undefined;
        show(I18n['com.affine.plugins.control-cancelled']());
        return false;
      }
      selected.signal?.throwIfAborted();
      selected.validate?.();
      signal.throwIfAborted();
      pending = undefined;
      const item = selected;
      selected = null;
      return update(item, user);
    } catch (error) {
      if (pending === request) {
        pending = undefined;
        // A failed permission refresh cannot keep an earlier sensitive
        // label visible. Cancellation and invalid input keep the choice.
        if (
          source.signal &&
          !signal.aborted &&
          (!(error instanceof PluginError) ||
            !['busy', 'invalid', 'not_found'].includes(error.code) ||
            (error.code === 'not_found' && (user || current?.id === id)))
        )
          release();
        show(
          signal.aborted ? '' : I18n['com.affine.plugins.control-missing']()
        );
      }
      throw error;
    } finally {
      selected?.dispose?.();
      observe?.disconnect();
      // Some mobile sheets leave focus on their parent dialog. Restore
      // only if focus did not move to a different control.
      const doc = root.ownerDocument;
      const active = doc.activeElement;
      if (
        focused &&
        trigger.isConnected &&
        !trigger.disabled &&
        (!active || active === doc.body || active === root.closest('dialog'))
      )
        trigger.focus({ preventScroll: true });
    }
  };
  trigger.onclick = event => {
    if (event.isTrusted && trigger.isConnected && !trigger.disabled && !pending)
      run().catch(() => {});
  };
  clear.onclick = event => {
    if (!event.isTrusted || !clear.isConnected || clear.disabled) return;
    update(null, true);
    trigger.focus();
  };
  const picker = Object.assign(root, {
    signal: end.signal,
    dispose: stop,
    choose: () => run(),
    async set(id: string | null) {
      if (id === undefined) invalid();
      await run(id);
    },
  });
  signal?.addEventListener('abort', stop, { once: true });
  source.signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted || source.signal?.aborted) stop();
  show();
  const fields = {
    get value() {
      return current?.id ?? null;
    },
    get disabled() {
      return disabled;
    },
    set disabled(value: boolean) {
      if (end.signal.aborted) return;
      if (typeof value !== 'boolean') invalid();
      disabled = value;
      if (disabled) pending?.abort();
      show();
    },
  };
  return Object.defineProperties(
    picker,
    Object.getOwnPropertyDescriptors(fields)
  ) as typeof picker & typeof fields;
}

export function sharedControls(lifetime: Lifetime, targets?: SharedTargets) {
  function target(
    kind: 'person' | 'relationship',
    ws: WorkspaceInfo,
    label: string,
    options?: Options
  ) {
    return control(
      lifetime,
      label,
      () => {
        if (!targets)
          throw new PluginError(
            'unavailable',
            'Workspace controls unavailable'
          );
        return targets(kind, ws);
      },
      options
    );
  }
  return {
    badge: (label: string, options?: { tone?: Tone }) =>
      badge(lifetime, label, options),
    picker: (label: string, items: readonly Choice[], options?: Options) =>
      control(lifetime, label, () => choices(lifetime, label, items), options),
    person: (ws: WorkspaceInfo, label: string, options?: Options) =>
      target('person', ws, label, options),
    relationship: (ws: WorkspaceInfo, label: string, options?: Options) =>
      target('relationship', ws, label, options),
  };
}
