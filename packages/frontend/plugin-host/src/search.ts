// Text that plugins add to the search index. nbstore may be in a SharedWorker,
// so never transfer callbacks or a live Y.Doc.

export type ContentRequest = {
  workspace: string;
  docId: string;
  blockId: string;
  flavour: string;
  blobId?: string;
};

export type IndexProvider = {
  owner: { manifest: { id: string } };
  /** Unique within the plugin. */
  id: string;
  /** The same version gives the same text for a note that did not change. */
  version: number | string;
  flavours?: readonly string[];
  fn: (
    request: ContentRequest & { signal: AbortSignal }
  ) => string | Promise<string>;
  report?: (problem: 'failed' | 'truncated', detail: unknown) => void;
};

type Declaration = {
  key: string;
  plugin: string;
  version: number | string;
  flavours?: string[];
};
/** Providers of a plugin that has not started yet have no `live` number. */
type Announced = Declaration & { live?: number };

type Block = {
  get(field: 'blockId' | 'blob' | 'flavour'): string | string[] | undefined;
  insert(field: 'content', value: string): void;
};
type Contribution = { blockId: string; provider: string; text: string };
type Renderer = {
  revision: number;
  providers: Announced[];
  /** It missed a deadline. Do not wait for it again until it says something. */
  silent: boolean;
  /** Runs while it owes an answer. */
  expiry?: ReturnType<typeof setTimeout>;
};
type Batch = {
  key: string;
  timestamp: number;
  /** Providers that have something to say about this note. */
  wanted: Set<string>;
  answered: Set<string>;
  /** Some of them could not be asked, and may be there later. */
  absent: boolean;
  waiting: Set<string>;
  unfinished: Map<string, string[]>;
  results: Map<string, Contribution>;
  ready: PromiseWithResolvers<void>;
  expiry?: ReturnType<typeof setTimeout>;
  queued: boolean;
  applied: boolean;
};

const name = 'affine-ext:index:4';
const storageKey = 'search-providers';
const maxLength = 100_000;
/** Calls into one plugin at a time, in each window. */
const maxConcurrency = 4;
const callTimeoutMs = 10_000;
const firstReplyMs = 60;
const heartbeatMs = 5000;
const lateReplyWindowMs = 10_000;
/** A window that says nothing for so long after a question has crashed. */
const crashedMs = 30_000;

/**
 * The block types that both of AFFiNE's crawlers pass on: `readAllBlocksFromDoc`
 * and `affine_doc_loader` in the native apps. For any other type the indexer
 * reads the note again, and adds only blocks that the crawler left out. So a
 * type that is missing here costs time, but one too many loses text.
 */
const crawledFlavours = new Set(
  [
    'page',
    'paragraph',
    'list',
    'code',
    'embed-linked-doc',
    'embed-synced-doc',
    'attachment',
    'image',
    'surface',
    'database',
    'latex',
    'table',
    'bookmark',
    'embed-youtube',
    'embed-figma',
    'embed-github',
    'embed-loom',
  ].map(type => `affine:${type}`)
);

const scalar = (value: string | string[] | undefined) =>
  Array.isArray(value) ? value[0] : value;
const uniqueId = () =>
  globalThis.crypto?.randomUUID?.() ?? String(Math.random());
const handles = (flavours: readonly string[] | undefined, flavour: string) =>
  !flavours || flavours.includes(flavour);

function limiter(max: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(run: () => Promise<T>) => {
    if (active < max) {
      active++;
    } else {
      // The finished call hands over its slot.
      await new Promise<void>(resolve => waiting.push(resolve));
    }
    try {
      return await run();
    } finally {
      const next = waiting.shift();
      if (next) {
        next();
      } else {
        active--;
      }
    }
  };
}

/** One call, which ends with the batch or the time limit even if `fn` hangs. */
async function ask(
  { fn }: IndexProvider,
  request: ContentRequest,
  batch: AbortSignal
) {
  batch.throwIfAborted();
  const call = new AbortController();
  const stop = () => call.abort(batch.reason);
  batch.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(
    () => call.abort(new Error('Search provider timed out')),
    callTimeoutMs
  );
  try {
    return await Promise.race([
      new Promise<never>((_, reject) => {
        call.signal.addEventListener('abort', () => reject(call.signal.reason));
      }),
      (async () => fn({ ...request, signal: call.signal }))(),
    ]);
  } finally {
    clearTimeout(timer);
    batch.removeEventListener('abort', stop);
  }
}

type ListenOptions = {
  /** Remembers the providers of this device between starts. */
  storage?: Pick<Storage, 'getItem' | 'setItem'>;
  /** Whether an enabled plugin has not finished starting. */
  starting?: (plugin: string) => boolean;
};

function memory(): NonNullable<ListenOptions['storage']> {
  const values = new Map<string, string>();
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
  };
}

/** The window's side: answers the indexer for the plugins that run here. */
export function listen(
  workspace: () => string | undefined,
  providers: () => IndexProvider[],
  { storage = memory(), starting = () => false }: ListenOptions = {}
) {
  if (typeof BroadcastChannel === 'undefined') {
    return Object.assign(() => {}, {
      announce() {},
      invalidate(_docIds?: string[]) {},
    });
  }
  const channel = new BroadcastChannel(name);
  const renderer = uniqueId();
  const batches = new Map<string, AbortController>();
  const pools = new Map<string, ReturnType<typeof limiter>>();
  const serials = new WeakMap<IndexProvider, number>();
  // Until an indexer confirms them. It can start after the plugins.
  const invalidations = new Map<
    string,
    { workspace: string; docIds?: string[] }
  >();
  let registered = 0;
  let revision = 0;
  let suspended = false;
  let bound: string | undefined;
  let announced: Announced[] = [];

  const keyOf = ({ owner, id }: IndexProvider) => `${owner.manifest.id}:${id}`;

  function saved(): Declaration[] | undefined {
    try {
      const value: unknown = JSON.parse(storage.getItem(storageKey) ?? 'null');
      return Array.isArray(value) ? value : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The providers here and those of plugins that are still starting. Without
   * the latter, each start would remove their text and then add it again.
   * An empty list counts too. The list is saved for each account, but all
   * accounts on this device share the index of a workspace.
   */
  function describe(): Announced[] {
    const live = providers().map((provider): Announced => {
      if (!serials.has(provider)) {
        serials.set(provider, ++registered);
      }
      return {
        key: keyOf(provider),
        plugin: provider.owner.manifest.id,
        version: provider.version,
        flavours: provider.flavours && [...provider.flavours].sort(),
        live: serials.get(provider),
      };
    });
    const before = saved() ?? [];
    const all: Announced[] = [
      ...live,
      ...before.filter(
        ({ key, plugin }) =>
          starting(plugin) && !live.some(item => item.key === key)
      ),
    ].sort((a, b) => (a.key < b.key ? -1 : 1));
    const next = JSON.stringify(all.map(({ live: _, ...rest }) => rest));
    if (next !== JSON.stringify(before)) {
      try {
        storage.setItem(storageKey, next);
      } catch (error) {
        console.warn('Search providers were not saved', error);
      }
    }
    return all;
  }

  const post = (message: object) =>
    channel.postMessage({ workspace: bound, renderer, ...message });

  function abortBatches() {
    for (const controller of batches.values()) {
      controller.abort(new DOMException('Superseded', 'AbortError'));
    }
    batches.clear();
  }
  function disconnect() {
    abortBatches();
    if (bound) {
      post({ revision: null });
      bound = undefined;
    }
  }
  function publish() {
    post({ revision, providers: announced });
    for (const [token, { workspace, docIds }] of invalidations) {
      if (workspace === bound) {
        post({ invalidate: token, docIds });
      }
    }
  }
  function announce() {
    if (suspended) {
      return;
    }
    const list = describe();
    const next = workspace();
    if (next !== bound) {
      disconnect();
    } else if (JSON.stringify(list) === JSON.stringify(announced)) {
      return;
    }
    bound = next;
    announced = list;
    if (bound) {
      abortBatches();
      revision++;
      publish();
    }
  }
  announce();
  // React cleanup is not guaranteed on navigation. A shared worker may
  // outlive this page, including while it sits in the back-forward cache.
  const suspend = () => {
    suspended = true;
    disconnect();
  };
  const resume = (event: PageTransitionEvent) => {
    if (event.persisted) {
      suspended = false;
      announce();
    }
  };
  globalThis.addEventListener?.('pagehide', suspend);
  globalThis.addEventListener?.('pageshow', resume);

  async function answer(
    key: string,
    docId: string,
    requests: ContentRequest[],
    versions: Record<string, number | string>
  ) {
    const controller = new AbortController();
    const { signal } = controller;
    batches.set(key, controller);
    let results: Contribution[] = [];
    const failed = new Set<string>();
    // Send a partial reply on the first deadline, then batch late text even
    // if another callback never settles. Never run a provider again to fetch
    // a result we already have.
    let timer: ReturnType<typeof setTimeout> | undefined;
    function send(complete: boolean) {
      clearTimeout(timer);
      timer = undefined;
      if (!signal.aborted) {
        post({ key, docId, results, complete, failed: [...failed] });
        results = [];
      }
    }
    const flush = () => send(false);
    timer = setTimeout(flush, firstReplyMs);
    // A long queue behind a slow provider is no reason to give up on it.
    const heartbeat = setInterval(flush, heartbeatMs);
    const calls = providers().flatMap(provider => {
      const id = keyOf(provider);
      if (versions[id] !== provider.version) {
        return [];
      }
      const { report } = provider;
      const plugin = provider.owner.manifest.id;
      const pool = pools.get(plugin) ?? limiter(maxConcurrency);
      pools.set(plugin, pool);
      return requests
        .filter(({ flavour }) => handles(provider.flavours, flavour))
        .map(request =>
          pool(async () => {
            try {
              const text = await ask(provider, request, signal);
              if (typeof text !== 'string' || !text) {
                return;
              }
              if (text.length > maxLength) {
                report?.('truncated', request);
              }
              results.push({
                blockId: request.blockId,
                provider: id,
                text: text.slice(0, maxLength),
              });
              timer ??= setTimeout(flush, firstReplyMs);
            } catch (error) {
              if (!signal.aborted) {
                failed.add(id);
                report?.('failed', error);
              }
            }
          })
        );
    });
    await Promise.all(calls);
    clearInterval(heartbeat);
    send(true);
    if (batches.get(key) === controller) {
      batches.delete(key);
    }
  }

  channel.onmessage = ({ data }) => {
    if (!bound || data?.workspace !== bound) {
      return;
    }
    if (data.probe) {
      publish();
    } else if (typeof data.ack === 'string') {
      invalidations.delete(data.ack);
    } else if (typeof data.cancel === 'string') {
      if (data.only && data.only !== renderer) {
        return;
      }
      const batch = batches.get(data.cancel);
      batch?.abort(new DOMException('Superseded', 'AbortError'));
      batches.delete(data.cancel);
    } else if (Array.isArray(data.requests)) {
      answer(data.key, data.docId, data.requests, data.versions).catch(
        console.error
      );
    }
  };
  return Object.assign(
    () => {
      globalThis.removeEventListener?.('pagehide', suspend);
      globalThis.removeEventListener?.('pageshow', resume);
      suspend();
      channel.close();
    },
    {
      announce,
      /** Ask for the text of these notes again, or of all. */
      invalidate(docIds?: string[]) {
        if (bound) {
          const token = uniqueId();
          invalidations.set(token, { workspace: bound, docIds });
          post({ invalidate: token, docIds });
        }
      },
    }
  );
}

// The index stores one number with each note's clock. Beside the version of
// the index itself, it says which providers were asked and whether they added
// text. All clients keep 53 bits of it, and builds without plugins read an
// unknown version, which makes them index the note again.
const versionUnit = 4096;
const fingerprints = 2 ** 39;
/** This note lacks text that a later start may be able to add. */
const incompleteVersion = -1;

function encode(base: number, fingerprint: number, enriched: boolean) {
  return fingerprint
    ? base + versionUnit * (fingerprint * 2 + Number(enriched))
    : base;
}

function decode(version: number) {
  const rest = Math.floor(version / versionUnit);
  return {
    base: version % versionUnit,
    fingerprint: Math.floor(rest / 2),
    enriched: rest % 2 === 1,
  };
}

// cyrb53, a public-domain hash. Zero stands for no providers.
function hash(text: string) {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  a =
    Math.imul(a ^ (a >>> 16), 2246822507) ^
    Math.imul(b ^ (b >>> 13), 3266489909);
  b =
    Math.imul(b ^ (b >>> 16), 2246822507) ^
    Math.imul(a ^ (a >>> 13), 3266489909);
  const value = 4294967296 * (2097151 & b) + (a >>> 0);
  return (value % (fingerprints - 1)) + 1;
}

const isNewer = (a: number | string, b: number | string) =>
  String(a).localeCompare(String(b), 'en', { numeric: true }) > 0;

/**
 * The indexer's side. `schedule` queues one note or all, which then only
 * compares their versions. With `stale`, their stored clocks must go first,
 * and it returns a promise for that.
 */
export function createPluginIndex(
  workspace: string,
  schedule: (docId?: string, stale?: boolean) => unknown,
  indexVersion = 1
) {
  if (
    typeof BroadcastChannel === 'undefined' ||
    typeof indexedDB === 'undefined'
  ) {
    return;
  }
  const channel = new BroadcastChannel(name);
  const renderers = new Map<string, Renderer>();
  const pending = new Map<string, Batch>();
  /** Notes that have all the text they can get for now. */
  const indexed = new Set<string>();
  /** Notes that lack the text of a provider which did not answer. */
  const awaiting = new Set<string>();
  /** Notes whose text was withdrawn after they were last read. */
  const stale = new Set<string>();
  /** The same for every note, except those read since. */
  let allStale = false;
  const reread = new Set<string>();
  const withdrawing = new Set<string>();
  const settled = new Map<string, { timestamp: number; version: number }>();
  // Undefined until a window reports. What the index holds then stands.
  let declared: Map<string, Declaration> | undefined;
  let signature: string | undefined;
  let fingerprint = 0;
  /** A note kept its plugin text because no window had reported yet. */
  let assumed = false;
  let closed = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const probe = () => channel.postMessage({ workspace, probe: true });

  function forget(docId: string) {
    const batch = pending.get(docId);
    if (batch) {
      clearTimeout(batch.expiry);
      batch.ready.resolve();
      pending.delete(docId);
      if (batch.unfinished.size) {
        channel.postMessage({ workspace, cancel: batch.key });
      }
    }
    indexed.delete(docId);
    awaiting.delete(docId);
    settled.delete(docId);
  }

  function reset() {
    for (const id of pending.keys()) {
      forget(id);
    }
    indexed.clear();
    awaiting.clear();
    settled.clear();
  }

  /** Whether the providers of all windows together are different now. */
  function review() {
    // The last window may only be reloading. Its text stays until another one
    // reports different providers.
    if (!renderers.size) {
      return false;
    }
    const next = new Map<string, Declaration>();
    for (const { providers } of renderers.values()) {
      for (const { key, plugin, version, flavours } of providers) {
        const other = next.get(key);
        // After an update, windows that still run the old code do not count.
        if (!other || isNewer(version, other.version)) {
          next.set(key, { key, plugin, version, flavours });
        }
      }
    }
    const list = [...next.values()].sort((a, b) => (a.key < b.key ? -1 : 1));
    const text = JSON.stringify(
      list.map(({ key, version, flavours }) => [key, version, flavours ?? null])
    );
    if (text === signature) {
      return false;
    }
    const isNews = !!declared || !!list.length || assumed;
    declared = next;
    signature = text;
    fingerprint = list.length ? hash(text) : 0;
    return isNews;
  }

  function leave(renderer: string) {
    clearTimeout(renderers.get(renderer)?.expiry);
    renderers.delete(renderer);
    for (const [docId, batch] of pending) {
      const keys = batch.unfinished.get(renderer);
      if (!keys) {
        continue;
      }
      batch.unfinished.delete(renderer);
      batch.waiting.delete(renderer);
      const others = new Set([...batch.unfinished.values()].flat());
      batch.absent ||= keys.some(
        key => !batch.answered.has(key) && !others.has(key)
      );
      if (!batch.waiting.size) {
        batch.ready.resolve();
      }
      conclude(docId, batch);
    }
    if (review()) {
      reset();
      schedule();
    }
  }

  /**
   * A crashed window does not say that it left, and its providers would count
   * forever. Call this with a probe. A window that was only frozen gets that
   * probe when it wakes up, and then reports again.
   */
  function expectAnswer(renderer: string) {
    const known = renderers.get(renderer);
    if (known) {
      known.expiry ??= setTimeout(() => leave(renderer), crashedMs);
    }
  }

  /**
   * Withdraw the text of these notes, or of all. Confirm it only when no
   * stored clock vouches for the old text any more. If this worker stops
   * earlier, the window tells the next one.
   */
  async function withdraw(token: string, docIds: string[] | undefined) {
    if (withdrawing.has(token)) {
      return;
    }
    withdrawing.add(token);
    for (const docId of docIds ?? []) {
      forget(docId);
      stale.add(docId);
    }
    if (!docIds) {
      reset();
      stale.clear();
      reread.clear();
      allStale = true;
    }
    try {
      await Promise.all(
        (docIds ?? [undefined]).map(docId => schedule(docId, true))
      );
      if (!closed) {
        channel.postMessage({ workspace, ack: token });
      }
    } catch (error) {
      console.error('Plugin text was not refreshed', error);
    } finally {
      withdrawing.delete(token);
    }
  }

  /** Try the notes again that lack text. */
  function resume() {
    // Forgetting a note also removes it from this list.
    const ids = [...awaiting];
    for (const docId of ids) {
      forget(docId);
      schedule(docId);
    }
  }

  function isComplete({ wanted, answered }: Batch) {
    return [...wanted].every(key => answered.has(key));
  }
  const versionOf = (batch: Batch) =>
    isComplete(batch)
      ? encode(indexVersion, fingerprint, batch.results.size > 0)
      : incompleteVersion;

  function finish(docId: string, batch: Batch) {
    if (batch.queued || batch.unfinished.size) {
      return false;
    }
    clearTimeout(batch.expiry);
    pending.delete(docId);
    if (!batch.absent) {
      indexed.add(docId);
    }
    if (!isComplete(batch)) {
      awaiting.add(docId);
    }
    return true;
  }

  /** The rows are stored without the last answers, which added nothing. */
  function conclude(docId: string, batch: Batch) {
    if (batch.applied && finish(docId, batch) && isComplete(batch)) {
      // Only their version is wrong now.
      const { timestamp } = batch;
      settled.set(docId, { timestamp, version: versionOf(batch) });
      schedule(docId);
    }
  }

  function receive(renderer: string, data: any) {
    const { key, docId, results, complete, failed } = data;
    const batch = pending.get(docId);
    const keys = batch?.unfinished.get(renderer);
    if (!batch || batch.key !== key || !keys) {
      return;
    }
    const late = !batch.waiting.size;
    const previousSize = batch.results.size;
    batch.waiting.delete(renderer);
    if (complete) {
      batch.unfinished.delete(renderer);
      for (const id of keys) {
        if (!failed?.includes(id)) {
          batch.answered.add(id);
        }
      }
    }
    for (const { blockId, provider, text } of results) {
      if (typeof text === 'string' && text) {
        batch.results.set(JSON.stringify([blockId, provider, text]), {
          blockId,
          provider,
          text,
        });
      }
    }
    if (!late) {
      if (!batch.waiting.size) {
        batch.ready.resolve();
      }
      return;
    }
    if (batch.results.size !== previousSize) {
      if (!batch.queued) {
        batch.queued = true;
        schedule(docId);
      }
    } else {
      conclude(docId, batch);
    }
    if (batch.expiry !== undefined && batch.unfinished.size) {
      expire(docId, batch);
    }
  }

  // An interrupted window must not pin a copy of every document's text for
  // the lifetime of the worker.
  function expire(docId: string, batch: Batch) {
    clearTimeout(batch.expiry);
    batch.expiry = setTimeout(() => {
      channel.postMessage({ workspace, cancel: batch.key });
      batch.unfinished.clear();
      finish(docId, batch);
    }, lateReplyWindowMs);
  }

  channel.onmessage = ({ data }) => {
    if (data?.workspace !== workspace || typeof data.renderer !== 'string') {
      return;
    }
    const { renderer, revision, providers, invalidate, docIds } = data;
    const known = renderers.get(renderer);
    if (known) {
      clearTimeout(known.expiry);
      known.expiry = undefined;
    }
    if (Array.isArray(data.results)) {
      receive(renderer, data);
    } else if (typeof invalidate === 'string') {
      withdraw(invalidate, Array.isArray(docIds) ? docIds : undefined).catch(
        console.error
      );
      return;
    } else if (revision === null) {
      leave(renderer);
      return;
    } else if (typeof revision === 'number' && Array.isArray(providers)) {
      if (known?.revision !== revision) {
        renderers.set(renderer, { revision, providers, silent: false });
        // What counts now depends on the other windows too.
        if (renderers.size > 1) {
          for (const id of renderers.keys()) {
            if (id !== renderer) {
              expectAnswer(id);
            }
          }
          probe();
        }
        if (review()) {
          reset();
          schedule();
          return;
        }
        // Text on its way from an earlier registration is obsolete.
        for (const [docId, batch] of pending) {
          if (batch.unfinished.has(renderer)) {
            forget(docId);
            schedule(docId);
          }
        }
        resume();
        return;
      }
    } else {
      return;
    }
    if (known?.silent) {
      known.silent = false;
      resume();
    }
  };
  // The renderer can start before the worker, or vice versa.
  probe();

  async function collect(docId: string, timestamp: number, blocks: Block[]) {
    const flavourOf = (block: Block) => scalar(block.get('flavour')) ?? '';
    const wanted = [...(declared?.values() ?? [])].filter(({ flavours }) =>
      blocks.some(block => handles(flavours, flavourOf(block)))
    );
    const unfinished = new Map<string, string[]>();
    for (const [id, { providers, silent }] of renderers) {
      const keys = wanted
        .filter(({ key, version }) =>
          providers.some(
            item =>
              item.live !== undefined &&
              item.key === key &&
              item.version === version
          )
        )
        .map(({ key }) => key);
      if (keys.length && !silent) {
        unfinished.set(id, keys);
      }
    }
    const asked = new Set([...unfinished.values()].flat());
    const batch: Batch = {
      key: uniqueId(),
      timestamp,
      wanted: new Set(wanted.map(({ key }) => key)),
      answered: new Set(),
      absent: wanted.some(({ key }) => !asked.has(key)),
      waiting: new Set(unfinished.keys()),
      unfinished,
      results: new Map(),
      ready: Promise.withResolvers<void>(),
      queued: false,
      applied: false,
    };
    pending.set(docId, batch);
    if (!unfinished.size) {
      return batch;
    }
    const requests = blocks
      .filter(block =>
        wanted.some(({ flavours }) => handles(flavours, flavourOf(block)))
      )
      .map(block => {
        const blobId = scalar(block.get('blob'));
        return {
          workspace,
          docId,
          blockId: scalar(block.get('blockId')),
          flavour: flavourOf(block),
          ...(blobId && { blobId }),
        };
      });
    const timer = setTimeout(batch.ready.resolve, 2500);
    channel.postMessage({
      workspace,
      docId,
      requests,
      versions: Object.fromEntries(
        wanted.map(({ key, version }) => [key, version])
      ),
      key: batch.key,
    });
    await batch.ready.promise;
    clearTimeout(timer);
    if (pending.get(docId) === batch && batch.waiting.size) {
      // Probe once for recovery instead of blocking every subsequent
      // document on a window that didn't even send a partial reply. What it
      // added to other notes is still right: it may only be frozen.
      for (const id of batch.waiting) {
        const renderer = renderers.get(id);
        if (renderer) {
          renderer.silent = true;
          expectAnswer(id);
        }
        batch.unfinished.delete(id);
        batch.absent = true;
        channel.postMessage({ workspace, cancel: batch.key, only: id });
      }
      batch.waiting.clear();
      clearTimeout(retry);
      retry = setTimeout(probe, 1000);
    }
    return batch;
  }

  /** `version` goes into the note's clock, together with the rows. */
  async function enrich(docId: string, blocks: Block[], timestamp: number) {
    stale.delete(docId);
    if (allStale) {
      reread.add(docId);
    }
    let batch = pending.get(docId);
    if (batch && batch.timestamp !== timestamp) {
      forget(docId);
      batch = undefined;
    }
    if (!batch) {
      forget(docId);
      batch = await collect(docId, timestamp, blocks);
      if (pending.get(docId) !== batch) {
        return { complete: false, enriched: false, version: incompleteVersion };
      }
    }
    let enriched = false;
    // Re-crawling can return blocks in a different order. Apply the
    // accumulated replies only to their original block IDs.
    const byId = new Map(
      blocks.map(block => [scalar(block.get('blockId')), block])
    );
    for (const { blockId, text } of batch.results.values()) {
      const block = byId.get(blockId);
      if (block) {
        block.insert('content', text);
        enriched = true;
      }
    }
    batch.queued = false;
    batch.applied = true;
    const complete = finish(docId, batch) && isComplete(batch);
    if (batch.unfinished.size && batch.expiry === undefined) {
      expire(docId, batch);
    }
    return {
      complete,
      enriched,
      version: complete ? versionOf(batch) : incompleteVersion,
    };
  }

  return {
    enrich,
    /** Whether a note indexed with this version needs no other text. */
    isCurrent(docId: string, version = indexVersion) {
      if (stale.has(docId) || (allStale && !reread.has(docId))) {
        return false;
      }
      if (indexed.has(docId)) {
        return true;
      }
      if (version < 0) {
        return false;
      }
      const stored = decode(version);
      if (stored.base !== indexVersion) {
        return false;
      }
      const fits =
        stored.fingerprint === fingerprint ||
        (!fingerprint && !stored.enriched);
      assumed ||= !declared && !fits;
      return !declared || fits;
    },
    /** The version of rows that turned out complete after they were stored. */
    settled(docId: string, timestamp: number) {
      const result = settled.get(docId);
      settled.delete(docId);
      return result?.timestamp === timestamp ? result.version : undefined;
    },
    /** Declared block types that a crawler of AFFiNE may leave out. */
    customFlavours() {
      const flavours = [...(declared?.values() ?? [])].flatMap(
        item => item.flavours ?? []
      );
      return new Set(flavours.filter(item => !crawledFlavours.has(item)));
    },
    forget(docId: string) {
      forget(docId);
      stale.delete(docId);
    },
    close() {
      closed = true;
      reset();
      clearTimeout(retry);
      for (const { expiry } of renderers.values()) {
        clearTimeout(expiry);
      }
      channel.close();
    },
  };
}
