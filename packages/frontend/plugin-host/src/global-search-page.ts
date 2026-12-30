import {
  type AccessContext,
  denied,
  openAccess,
  unavailable,
} from './access-session';
import { readableSubset } from './doc-visibility';
import { parse, PluginError } from './errors';
import {
  answer,
  expired,
  type GlobalQuery,
  pageSize,
  type ResultItem,
  type ResultProvider,
} from './global-search-types';
import { abortable, bounded } from './lifetime';
import { requireWorkspace } from './metadata-session';
import { isDenied } from './read-permission';

/** Each page is an active view. Losing access, unmounting or invalidating a
 * source closes pending callbacks and removes that page from the UI. */
export async function loadResults(
  context: AccessContext,
  workspace: string,
  provider: ResultProvider,
  opts: GlobalQuery,
  generation: AbortSignal
) {
  const { host, entry } = context;
  const { binding } = host;
  const stop = new AbortController();
  const external = AbortSignal.any([
    generation,
    stop.signal,
    ...(opts.signal ? [opts.signal] : []),
  ]);
  const session = openAccess(
    context,
    { id: workspace },
    ['search.provide'],
    external,
    true
  );
  const { core, signal, validate } = session;
  const { provide, run } = provider;
  const watched = new Map<string, () => void>();
  const visible = (id: string) =>
    host.grants.has(entry, 'notes.read') &&
    binding.hasDocument(id) &&
    !isDenied(binding, session.workspace, id);
  const verify = () => {
    for (const id of watched.keys()) {
      if (!visible(id)) return stop.abort(denied());
    }
  };
  const cancel = () => stop.abort(expired());
  const offline = () =>
    stop.abort(new PluginError('offline', 'Reconnect to search'));
  const cleanup = [
    binding.accessChanged.subscribe(verify),
    binding.changes.subscribe(({ docId }) => {
      if (watched.has(docId)) verify();
    }),
  ];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const dispose = () => {
    signal.removeEventListener('abort', dispose);
    clearTimeout(timer);
    while (cleanup.length) cleanup.pop()?.();
    for (const off of watched.values()) off();
    watched.clear();
    session.dispose();
    stop.abort(expired());
  };
  async function connect() {
    if (core.local) return;
    globalThis.addEventListener?.('offline', offline);
    cleanup.push(() => globalThis.removeEventListener?.('offline', offline));
    await session.request(
      () =>
        new Promise<void>(ready => {
          cleanup.push(
            core.access.watchAccess(
              'workspace.members.changed',
              cancel,
              cancel,
              { ready, offline }
            )
          );
        })
    );
  }
  async function access(ids: string[]) {
    await requireWorkspace(session);
    const allowed = await readableSubset(session, ids.filter(visible));
    validate();
    return allowed;
  }
  async function refresh() {
    const ids = [...watched.keys()];
    const allowed = await access(ids);
    if (ids.some(id => !allowed.has(id) || !visible(id)))
      return stop.abort(denied());
    schedule();
  }
  function schedule() {
    if (!core.local && !signal.aborted)
      timer = setTimeout(() => {
        refresh().catch(error => stop.abort(error));
      }, 15000);
  }
  // An extension may hold a callback forever. Give it a distinct, bounded
  // request signal and do not forward its errors or private data to the UI.
  async function call<T>(
    fn: (pending: AbortSignal) => T | Promise<T>,
    limit: number
  ) {
    validate();
    const timeout = new AbortController();
    const pending = AbortSignal.any([signal, timeout.signal]);
    try {
      return await bounded(
        () => abortable(pending, Promise.resolve(fn(pending))),
        limit
      );
    } catch {
      validate();
      throw unavailable();
    } finally {
      timeout.abort();
    }
  }
  async function read() {
    await requireWorkspace(session);
    const { signal: _signal, ...input } = opts;
    const raw = await call(
      pending =>
        provide({ ...input, workspace, limit: pageSize, signal: pending }),
      5000
    );
    validate();
    const result = parse(answer, raw);
    if (
      (result.nextCursor && result.nextCursor === opts.cursor) ||
      (!run && result.items.some(row => row.actions.length))
    )
      throw new PluginError('invalid', 'Invalid result page');
    const ids = result.items.flatMap(row => row.docIds);
    const allowed = await access(ids);
    return {
      items: result.items.filter(row =>
        row.docIds.every(id => allowed.has(id) && visible(id))
      ),
      nextCursor: result.nextCursor,
    };
  }
  try {
    await connect();
    const { items, nextCursor } = await read();
    validate();
    for (const id of new Set(items.flatMap(item => item.docIds))) {
      watched.set(id, binding.access?.watch(id) ?? (() => {}));
    }
    verify();
    validate();
    signal.addEventListener('abort', dispose, { once: true });
    schedule();
    let running = false;
    const used = new Set<ResultItem>();
    return {
      items,
      nextCursor,
      signal,
      dispose,
      async run(resultId: string, actionId: string) {
        validate();
        if (running) throw new PluginError('busy', 'Another action is running');
        const match = items.find(item => item.id === resultId);
        if (
          !run ||
          !match ||
          used.has(match) ||
          !match.actions.some(choice => choice.id === actionId)
        )
          throw expired();
        running = true;
        try {
          const current = (await read()).items.find(
            item => item.id === resultId
          );
          validate();
          if (!current || JSON.stringify(current) !== JSON.stringify(match))
            throw expired();
          used.add(match);
          await call(
            pending =>
              run({
                workspace,
                resultId,
                version: match.version,
                actionId,
                signal: pending,
              }),
            30000
          );
        } finally {
          running = false;
        }
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
export type ResultPage = Awaited<ReturnType<typeof loadResults>>;
