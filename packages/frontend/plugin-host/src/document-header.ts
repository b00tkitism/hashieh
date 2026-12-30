import type { AccessContext } from './access-session';
import {
  type HeaderItem,
  type HeaderProvider,
  headerProvider,
  type HeaderSource,
  provideDocumentHeader,
} from './document-header-provider';
import { parse, PluginError } from './errors';
import type { Host } from './host';
import { Signal } from './lifetime';
import { isEnabled } from './plugin';

type Registry = { sources: Map<string, HeaderSource>; changed: Signal<void> };
const registries = new WeakMap<Host, Registry>();
function registry(host: Host) {
  let found = registries.get(host);
  if (!found) {
    found = { sources: new Map(), changed: new Signal() };
    registries.set(host, found);
  }
  return found;
}

export function documentHeaderAPI(context: AccessContext) {
  const { host, entry } = context;
  return {
    register(input: HeaderProvider) {
      context.check('notes.read');
      const { lifetime, manifest } = entry;
      lifetime.assertActive();
      const offered = parse<HeaderProvider>(headerProvider, input);
      const key = manifest.id + ':' + offered.id;
      const { sources, changed } = registry(host);
      if (sources.has(key))
        throw new PluginError(
          'invalid',
          'Duplicate document header contribution'
        );
      if (
        [...sources.values()].filter(item => item.context.entry === entry)
          .length >= 4
      )
        throw new PluginError(
          'limit',
          'Up to four document header contributions per extension'
        );
      const grant = host.grants.signal(entry, 'notes.read');
      const controller = new AbortController();
      const source: HeaderSource = {
        context,
        key,
        signal: controller.signal,
        provider: {
          ...offered,
          provide: lifetime.timed('header:' + offered.id, offered.provide),
          run:
            offered.run &&
            lifetime.timed('header-action:' + offered.id, offered.run),
        },
        refresh: new Signal(),
      };
      sources.set(key, source);
      const sub = lifetime.add(() => {
        grant.removeEventListener('abort', sub.dispose);
        sources.delete(key);
        controller.abort();
        changed.emit();
      }, 'document-header');
      grant.addEventListener('abort', sub.dispose, { once: true });
      if (grant.aborted) sub.dispose();
      else changed.emit();
      return {
        dispose: sub.dispose,
        refresh() {
          lifetime.assertActive();
          if (source.signal.aborted)
            throw new PluginError('closed', 'Header contribution closed');
          context.check('notes.read');
          source.refresh.emit();
        },
      };
    },
  };
}

function observeSource(
  source: HeaderSource,
  docId: string,
  publish: (item?: HeaderItem) => void
) {
  const {
    context: { host, entry },
  } = source;
  const { binding } = host;
  let closed = false;
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  let current: AbortController | undefined;
  let pending: AbortController | undefined;
  let generation = 0;
  let displayed: HeaderItem | undefined;
  let running = false;
  let account = host.dataAccount;
  let enabled = isEnabled(entry.status);
  const draw = () =>
    publish(
      displayed
        ? { ...displayed, busy: running || !!scheduled || !!pending }
        : undefined
    );

  let retries = 0;
  function invalidate(withdraw: boolean, reconnect = false) {
    if (closed) return;
    generation++;
    const old = pending;
    pending = undefined;
    old?.abort();
    if (withdraw) {
      current?.abort();
      current = undefined;
      displayed = undefined;
    }
    const ready =
      enabled && !source.signal.aborted && binding.activeDocId === docId;
    if (!ready && scheduled) {
      clearTimeout(scheduled);
      scheduled = undefined;
    }
    if (!running && !scheduled && ready && (!reconnect || retries < 3)) {
      let delay = withdraw ? 10 : 180;
      if (reconnect) delay = 1000 * 2 ** retries++;
      scheduled = setTimeout(render, delay);
    }
    draw();
  }

  function render() {
    scheduled = undefined;
    if (closed || source.signal.aborted || !binding.hasDocument(docId)) return;
    const token = generation;
    const controller = new AbortController();
    pending = controller;
    const signal = AbortSignal.any([controller.signal, source.signal]);
    const ready = () => {
      if (
        closed ||
        token !== generation ||
        signal.aborted ||
        current !== controller
      )
        throw new PluginError('stale', 'Header changed');
    };
    const invoke = async (action: () => Promise<void>) => {
      ready();
      if (running)
        throw new PluginError('busy', 'A header action is in progress');
      running = true;
      draw();
      try {
        await action();
      } finally {
        running = false;
        invalidate(false);
      }
    };
    void provideDocumentHeader(source, docId, {
      signal,
      invalidate,
      invoke,
      ready,
    })
      .then(item => {
        if (token !== generation || signal.aborted || closed) {
          controller.abort();
          return;
        }
        pending = undefined;
        retries = 0;
        current?.abort();
        current = controller;
        displayed = item;
        draw();
      })
      .catch(error => {
        if (token !== generation || signal.aborted || closed) return;
        pending = undefined;
        controller.abort();
        current?.abort();
        current = undefined;
        displayed = undefined;
        draw();
        if (error instanceof PluginError && error.code === 'invalid')
          entry.lifetime.report('document-header', error);
      });
  }

  const reset = () => invalidate(true);
  const refresh = () => invalidate(false);
  const stops = [
    source.refresh.subscribe(refresh),
    host.grants.watch(entry, reset),
    binding.activeChanged.subscribe(reset),
    // A cold workspace can select its first page before the inventory loads.
    // Retry on arrival or restoration even if an earlier read had no lifetime.
    binding.changes.subscribe(change => {
      if (
        !current &&
        !pending &&
        change.docId === docId &&
        ['created', 'metadata', 'restored', 'replaced'].includes(change.kind) &&
        binding.hasDocument(docId)
      )
        reset();
    }),
    host.updates.subscribe(() => {
      const now = isEnabled(entry.status);
      if (account !== host.dataAccount || enabled !== now) {
        account = host.dataAccount;
        enabled = now;
        reset();
      }
    }),
    binding.accessChanged.subscribe(() => {
      if (!pending && !current) reset();
    }),
  ];
  globalThis.addEventListener?.('online', reset);
  globalThis.addEventListener?.('offline', reset);
  reset();
  return () => {
    closed = true;
    generation++;
    if (scheduled) clearTimeout(scheduled);
    for (const stop of stops) stop();
    globalThis.removeEventListener?.('online', reset);
    globalThis.removeEventListener?.('offline', reset);
    pending?.abort();
    current?.abort();
  };
}

/** The React header owns the observation. No active header means no provider
 * work or document access subscriptions, including in immersive mobile mode. */
export function observeDocumentHeader(
  host: Host,
  docId: string,
  publish: (items: HeaderItem[]) => void
) {
  const { sources, changed } = registry(host);
  const watches = new Map<HeaderSource, () => void>();
  const items = new Map<HeaderSource, HeaderItem>();
  const draw = () =>
    publish([...sources.values()].flatMap(source => items.get(source) ?? []));
  const refresh = () => {
    for (const [source, stop] of watches) {
      if (sources.get(source.key) === source) continue;
      stop();
      watches.delete(source);
      items.delete(source);
    }
    for (const source of sources.values()) {
      if (watches.has(source)) continue;
      watches.set(
        source,
        observeSource(source, docId, item => {
          if (item) items.set(source, item);
          else items.delete(source);
          draw();
        })
      );
    }
    draw();
  };
  const dispose = changed.subscribe(refresh);
  refresh();
  return () => {
    dispose();
    for (const stop of watches.values()) stop();
    watches.clear();
    items.clear();
  };
}
