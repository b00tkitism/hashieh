import { type AccessContext, openAccess } from './access-session';
import {
  type AllDocsRow,
  type AllDocsSpec,
  changeRows,
  providerSpec,
} from './all-docs-model';
import { PluginError } from './errors';
import type { Host } from './host';
import { Signal } from './lifetime';
import { checkedRows, validateSource } from './page-actions-access';
import type { WorkspaceInfo } from './workspace';

export type AllDocsSource = {
  key: string;
  owner: string;
  context: AccessContext;
  workspaceId: string;
  provider: AllDocsSpec;
  rows: ReadonlyMap<string, AllDocsRow>;
  signal: AbortSignal;
};

export type AllDocsSnapshot = {
  workspaceId: string;
  visible: ReadonlySet<string>;
  sources: readonly AllDocsSource[];
  /** A fresh projection supersedes stale clicks without cancelling commands
   * which have already been dispatched in the same live pane. */
  signal: AbortSignal;
  mount: AbortSignal;
};

type Registry = { sources: Map<string, AllDocsSource>; changed: Signal<void> };
const registries = new WeakMap<Host, Registry>();
function registry(host: Host) {
  let found = registries.get(host);
  if (!found) {
    found = { sources: new Map(), changed: new Signal() };
    registries.set(host, found);
  }
  return found;
}

export function allDocsAPI(context: AccessContext) {
  const { host, entry } = context;
  return {
    register(ws: WorkspaceInfo, raw: AllDocsSpec) {
      context.check('notes.read');
      const { lifetime, manifest } = entry;
      lifetime.assertActive();
      const offered = providerSpec(raw);
      const key = manifest.id + ':' + offered.id;
      const { sources, changed } = registry(host);
      if (sources.has(key))
        throw new PluginError('invalid', 'Duplicate All Docs contribution');
      if (
        sources.size >= 8 ||
        [...sources.values()].filter(item => item.context.entry === entry)
          .length >= 2
      )
        throw new PluginError('limit', 'Too many All Docs contributions');
      const controller = new AbortController();
      const session = openAccess(
        context,
        ws,
        ['notes.read'],
        controller.signal,
        true
      );
      const workspaceId = session.workspace.id;
      const source: AllDocsSource = {
        key,
        owner: manifest.name,
        workspaceId,
        context,
        signal: session.signal,
        provider: {
          ...offered,
          run:
            offered.run &&
            lifetime.timed('all-docs:' + offered.id, offered.run),
        },
        rows: new Map(),
      };
      sources.set(key, source);
      const watch = host.grants.watch(entry, () => changed.emit());
      const sub = lifetime.add(() => {
        session.signal.removeEventListener('abort', sub.dispose);
        sources.delete(key);
        watch();
        controller.abort();
        session.dispose();
        changed.emit();
      }, 'all-docs');
      session.signal.addEventListener('abort', sub.dispose, { once: true });
      if (session.signal.aborted) sub.dispose();
      else changed.emit();
      return {
        dispose: sub.dispose,
        update(rows: readonly AllDocsRow[], removeIds: readonly string[] = []) {
          const check = () => {
            if (source.signal.aborted || sources.get(key) !== source)
              throw new PluginError('closed', 'All Docs contribution closed');
            session.validate();
            validateSource(context, workspaceId);
          };
          check();
          const previous = source.rows;
          const next = changeRows(offered, previous, rows, removeIds);
          if (next.has(workspaceId))
            throw new PluginError('invalid', 'Expected a note ID');
          // Cloud visibility needs live subscriptions for the contributed
          // rows. Bound both residency and the worst-case subscription set.
          const limit = session.core.local ? 4096 : 256;
          const count = [...sources.values()].reduce(
            (total, other) =>
              total + (other === source ? next.size : other.rows.size),
            0
          );
          if (count > limit)
            throw new PluginError('limit', 'Too many All Docs rows');
          check();
          if (source.rows !== previous)
            throw new PluginError('stale', 'All Docs values changed');
          source.rows = next;
          changed.emit();
        },
      };
    },
  };
}

/** A page owns these resources only while it is the active All Docs pane.
 * Coalesce batches, drop authority immediately, never publish an old result. */
export function observeAllDocs(
  host: Host,
  workspaceId: string,
  publish: (snapshot?: AllDocsSnapshot) => void
) {
  const { sources, changed } = registry(host);
  const mounted = new AbortController();
  let current: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let retries = 0;
  let empty = true;
  const draw = (value?: AllDocsSnapshot) => {
    empty = !value;
    publish(value);
  };
  function reset(offline = false) {
    if (closed) return;
    const old = current;
    current = undefined;
    old?.abort();
    if (!empty) draw();
    if (timer || !sources.size || host.binding.workspace?.id !== workspaceId)
      return;
    if (offline && retries >= 3) return;
    const delay = offline ? 1000 * 2 ** retries++ : 35;
    timer = setTimeout(() => {
      timer = undefined;
      read().catch(() => {
        if (!closed) draw();
      });
    }, delay);
  }
  async function read() {
    if (closed) return;
    const entries = [...sources.values()].filter(
      item => item.workspaceId === workspaceId && !item.signal.aborted
    );
    if (!entries.length) return;
    const controller = new AbortController();
    current = controller;
    const signal = AbortSignal.any([
      controller.signal,
      ...entries.map(item => item.signal),
    ]);
    const invalidate = (offline = false) => {
      if (current === controller) reset(offline);
    };
    try {
      const ids = new Set<string>();
      for (const source of entries) {
        validateSource(source.context, workspaceId);
        for (const id of source.rows.keys()) ids.add(id);
      }
      await checkedRows(
        entries[0].context,
        workspaceId,
        [...ids],
        signal,
        invalidate,
        'display',
        visible => {
          if (closed || signal.aborted || current !== controller) return;
          retries = 0;
          draw({
            workspaceId,
            sources: entries,
            visible,
            signal,
            mount: mounted.signal,
          });
        }
      );
    } catch {
      if (current !== controller) return;
      current = undefined;
      controller.abort();
      draw();
    }
  }
  const refresh = () => reset();
  const stops = [
    changed.subscribe(refresh),
    host.binding.activeChanged.subscribe(refresh),
    host.binding.accessChanged.subscribe(() => {
      if (!current) refresh();
    }),
    host.binding.changes.subscribe(change => {
      if (!current && ['created', 'metadata', 'restored'].includes(change.kind))
        refresh();
    }),
  ];
  globalThis.addEventListener?.('online', refresh);
  globalThis.addEventListener?.('offline', refresh);
  draw();
  reset();
  return () => {
    closed = true;
    mounted.abort();
    if (timer) clearTimeout(timer);
    stops.forEach(stop => stop());
    globalThis.removeEventListener?.('online', refresh);
    globalThis.removeEventListener?.('offline', refresh);
    current?.abort();
  };
}
