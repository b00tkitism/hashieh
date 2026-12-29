import type { AffineIndexer } from './affine-workspace';
import { PluginError } from './errors';
import { abortable, bounded } from './lifetime';

export type Highlight = {
  field: 'title' | 'content';
  start: number;
  end: number;
};

export type SearchHit = {
  docId: string;
  title: string;
  score: number;
  blockId?: string;
  blockContent?: string;
  highlights?: Highlight[];
};

export type SearchPage = {
  items: SearchHit[];
  cursor?: string;
  indexing: boolean;
  unavailable?: 'remote' | 'local';
};

export type SearchOptions = {
  prefer?: 'local' | 'remote' | 'combined';
  limit?: number;
  cursor?: string;
  docIds?: string[];
  flavours?: string[];
  signal?: AbortSignal;
};

export type Reference = {
  docId: string;
  blockId: string;
  targetDocId: string;
  targetBlockId?: string;
  kind: 'link' | 'card' | 'embed' | 'cell';
};

export type ReferencePage = {
  items: Reference[];
  cursor?: string;
  complete: boolean;
};

export type ReferenceQuery = {
  from?: string;
  to?: string;
  blockId?: string;
  limit?: number;
  cursor?: string;
  signal?: AbortSignal;
};

/** What the queries need to know about the workspace. */
export type Notes = {
  /** Leaves out notes in Trash and those the server refused. */
  visible(id: string): boolean;
  title(id: string): string | undefined;
};

type Field = string | string[] | undefined;
type Row = {
  score: number;
  fields: Record<string, Field>;
  highlights?: Record<string, string[] | undefined>;
};
// The index accepts more than its generic types can tell about one query.
type Clause =
  | { type: 'match'; field: string; match: string }
  | { type: 'exists'; field: string }
  | { type: 'boost'; boost: number; query: Clause }
  | { type: 'boolean'; occur: 'must' | 'should'; queries: Clause[] };
type Source<T> = {
  subscribe(observer: {
    next(value: T): void;
    error(error: unknown): void;
    complete(): void;
  }): { unsubscribe(): void };
};
type Bucket = { key: string; score?: number; hits: { nodes: Row[] } };
type Page<T> = T & { pagination: { hasMore: boolean } };
type Status = {
  batterySaveMode?: boolean;
  completed: boolean;
  indexing: number;
  total: number;
  errorMessage?: string | null;
};
type Index = {
  state$: Source<Status>;
  search$(
    table: string,
    query: Clause,
    options: object
  ): Source<Page<{ nodes: Row[] }>>;
  aggregate$(
    table: string,
    query: Clause,
    field: string,
    options: object
  ): Source<Page<{ buckets: Bucket[] }>>;
};

// Servers refuse results after this position, and queries with more than 100
// clauses. The largest query here has 6 and one for each block type, and then
// two lists of notes that share the rest.
const remoteDepth = 10_000;
const remoteFlavours = 80;
const remoteNotes = (flavours: number) =>
  Math.min(40, Math.floor((100 - 6 - flavours) / 2));
const localTitles = 500;
const pageRows = 200;
const referenceRows = 200;

const match = (field: string, value: string): Clause => ({
  type: 'match',
  field,
  match: value,
});
const all = (...queries: Clause[]): Clause => ({
  type: 'boolean',
  occur: 'must',
  queries,
});
const any = (field: string, values: Iterable<string>): Clause => ({
  type: 'boolean',
  occur: 'should',
  queries: [...values].map(value => match(field, value)),
});
const list = (value: Field) =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];
const first = (value: Field) => list(value)[0] || undefined;

/** The first value. Aborting also ends the work in the indexer. */
function take<T>(source: Source<T>, signal: AbortSignal) {
  let subscription: { unsubscribe(): void } | undefined;
  const value = new Promise<T>((resolve, reject) => {
    signal.throwIfAborted();
    subscription = source.subscribe({
      next: resolve,
      error: reject,
      complete: () => reject(new PluginError('unavailable', 'No index')),
    });
  });
  return abortable(signal, value).finally(() => subscription?.unsubscribe());
}

const status = async (index: Index, signal: AbortSignal) => {
  const state = await take(index.state$, signal);
  return {
    // A client that cannot index says that it finished with nothing.
    complete: state.completed && state.total > 0,
    limited: state.batterySaveMode === true,
    // A note that cannot be read stays out until it changes.
    indexing: !state.completed && (state.indexing > 0 || !state.errorMessage),
  };
};

export async function batteryLimited(
  indexer: AffineIndexer,
  signal: AbortSignal
) {
  const { complete, limited } = await status(
    indexer as unknown as Index,
    signal
  );
  return limited && !complete;
}

// Only pass recently authorized IDs. A delayed index can still return partial
// results, so release all priorities after a short wait on the first page.
export async function prioritizeNotes(
  indexer: AffineIndexer,
  ids: string[],
  signal: AbortSignal
) {
  if (!ids.length) return;
  const priority = new AbortController();
  const pending = AbortSignal.any([priority.signal, signal]);
  try {
    pending.throwIfAborted();
    await bounded(
      () =>
        Promise.all(
          ids.map(id =>
            indexer.waitForDocCompletedWithPriority(id, 10, pending)
          )
        ),
      1500
    );
  } catch {
    signal.throwIfAborted();
  } finally {
    priority.abort();
  }
}

function limitOf(limit: number | undefined, max: number, fallback: number) {
  if (limit === undefined) {
    return fallback;
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > max) {
    throw new PluginError('invalid', `limit must be from 1 to ${max}`);
  }
  return limit;
}

function position(cursor: string | undefined, pattern: RegExp) {
  if (cursor === undefined) {
    return undefined;
  }
  const found = pattern.exec(String(cursor));
  if (!found) {
    throw new PluginError('invalid', 'Unknown cursor');
  }
  return found;
}

type Marked = { text: string; ranges: [number, number][] };

// Notes can contain any markup, so mark matches with words that no note can
// know and take them out again. They are plain ASCII, which every search
// engine passes on unchanged.
function markers() {
  const word = `m${crypto.randomUUID().replaceAll('-', '')}`;
  const before = `<${word}>`;
  const end = `</${word}>`;
  return {
    highlight: (field: string) => [{ field, before, end }],
    read(value: string | undefined): Marked {
      const ranges: [number, number][] = [];
      let text = '';
      for (const [i, part] of (value ?? '').split(before).entries()) {
        const [marked, ...rest] = i ? part.split(end) : ['', part];
        if (marked) {
          ranges.push([text.length, text.length + marked.length]);
        }
        text += marked + rest.join('');
      }
      return { text, ranges };
    },
  };
}

/** Find an excerpt in the text it was cut from. */
function locate(whole: string | undefined, excerpt: Marked): Marked {
  if (!whole) {
    return excerpt;
  }
  const { text, ranges } = excerpt;
  for (const start of text.startsWith('...') ? [0, 3] : [0]) {
    for (const end of text.endsWith('...') ? [0, 3] : [0]) {
      const at = whole.indexOf(text.slice(start, text.length - end));
      if (at >= 0) {
        const shift = at - start;
        return {
          text: whole,
          ranges: ranges.map(([from, to]) => [from + shift, to + shift]),
        };
      }
    }
  }
  // The title changed after the note was indexed.
  return { text: whole, ranges: [] };
}

function hit(
  docId: string,
  score: number | undefined,
  title: Marked,
  blockId: string | undefined,
  content: Marked | undefined
): SearchHit {
  const highlights = [
    ...title.ranges.map(([start, end]) => ({
      field: 'title' as const,
      start,
      end,
    })),
    ...(content?.ranges ?? []).map(([start, end]) => ({
      field: 'content' as const,
      start,
      end,
    })),
  ];
  return {
    docId,
    title: title.text,
    score: score ?? 0,
    ...(blockId ? { blockId } : {}),
    ...(content?.text ? { blockContent: content.text } : {}),
    ...(highlights.length ? { highlights } : {}),
  };
}

/**
 * Notes that contain the text, then database rows that link to a note with a
 * matching title. A cursor names the part and the position in it. The second
 * part takes the matching titles in groups that fit into one query.
 *
 * A position counts what the index finds. A server afterwards leaves out notes
 * that this account cannot read or that are being indexed, and does not say
 * how many. So only `hasMore` tells the end, and a position inside such a page
 * is where the page starts and how many of its notes were used.
 */
export async function searchNotes(
  indexer: AffineIndexer,
  notes: Notes,
  text: string,
  options: SearchOptions,
  signal: AbortSignal,
  mode?: 'direct'
): Promise<SearchPage> {
  const index = indexer as unknown as Index;
  const limit = limitOf(options.limit, pageRows, 50);
  const start = position(
    options.cursor,
    /^(?:c|r(\d{1,6})\.)(\d{1,9})(?:\.(\d{1,3}))?$/
  );
  let group = Number(start?.[1] ?? 0);
  let skip = Number(start?.[2] ?? 0);
  let used = Number(start?.[3] ?? 0);
  const prefer = options.prefer === 'remote' ? 'remote' : 'local';
  const remote = prefer === 'remote';
  const docIds = options.docIds && new Set(options.docIds);
  const flavours = options.flavours && [...new Set(options.flavours)];
  if (remote && flavours && flavours.length > remoteFlavours) {
    throw new PluginError(
      'invalid',
      `A server takes at most ${remoteFlavours} flavours`
    );
  }
  const groupSize = remote ? remoteNotes(flavours?.length ?? 0) : localTitles;
  // Results that are left out here or by the server must not cost a request
  // each when the caller wants few, so every request reads more than the last.
  let size = Math.min(used + limit, pageRows);
  const items: SearchHit[] = [];
  const indexing =
    mode === 'direct' && remote
      ? false
      : (await status(index, signal)).indexing;
  if (!text.trim() || docIds?.size === 0 || flavours?.length === 0) {
    return { items, indexing };
  }
  const inFlavours = flavours ? [any('flavour', flavours)] : [];
  const scope = [
    ...inFlavours,
    // Results outside a longer list are dropped below.
    ...(docIds && (!remote || docIds.size <= groupSize)
      ? [any('docId', docIds)]
      : []),
  ];
  const wanted = (id: string) =>
    notes.visible(id) && (!docIds || docIds.has(id));
  const marks = markers();
  const content = match('content', text);

  /** How many results can be read from here. */
  const room = (from: number, count: number) =>
    remote ? Math.min(count, remoteDepth - from) : count;

  /**
   * Add the notes of a query from the current position on. Returns the next
   * position if the page is full before the query ends.
   */
  async function add(
    query: Clause,
    hits: object,
    read: (buckets: Bucket[]) => Promise<(SearchHit | undefined)[]>
  ) {
    for (let count; (count = room(skip, size)) > 0;) {
      const { buckets, pagination } = await take(
        index.aggregate$('block', query, 'docId', {
          pagination: { limit: count, skip },
          hits,
          prefer: mode === 'direct' && remote ? 'require-remote' : prefer,
        }),
        signal
      );
      const found = await read(buckets.slice(used));
      for (const [n, item] of found.entries()) {
        const i = used + n;
        if (items.length === limit) {
          return buckets.length === count ? `${skip + i}` : `${skip}.${i}`;
        }
        // The index can change between two requests.
        if (item && !items.some(({ docId }) => docId === item.docId)) {
          items.push(item);
        }
      }
      used = Math.max(0, used - buckets.length);
      skip += count;
      size = Math.min(size * 4, pageRows);
      if (!pagination.hasMore) {
        break;
      }
      if (items.length === limit) {
        return `${skip}`;
      }
    }
    skip = 0;
    used = 0;
    return undefined;
  }

  if (start?.[1] === undefined) {
    const next = await add(
      all(
        content,
        {
          type: 'boolean',
          occur: 'should',
          queries: [
            content,
            {
              type: 'boost',
              boost: 1.5,
              query: match('flavour', 'affine:page'),
            },
          ],
        },
        ...scope
      ),
      {
        pagination: { limit: 2, skip: 0 },
        fields: ['blockId', 'flavour'],
        highlights: marks.highlight('content'),
      },
      async buckets =>
        buckets.map(({ key, score, hits }) => {
          if (!wanted(key)) {
            return undefined;
          }
          const [best, second] = hits.nodes;
          const read = (row?: Row) => marks.read(row?.highlights?.content?.[0]);
          const titled = first(best?.fields.flavour) === 'affine:page';
          const block = titled ? second : best;
          const whole = notes.title(key);
          return hit(
            key,
            score ?? best?.score,
            titled
              ? locate(whole, read(best))
              : { text: whole ?? '', ranges: [] },
            first(block?.fields.blockId),
            block && read(block)
          );
        })
    );
    if (next) {
      return { items, cursor: `c${next}`, indexing };
    }
  }
  // Cross-index queries merge direct matches only. A row selected via
  // another note's title would need separate access checks for both.
  if (mode === 'direct') return { items, indexing };
  if (items.length === limit) {
    return { items, cursor: 'r0.0', indexing };
  }

  async function readTitles(group: number) {
    const titles = new Map<string, Marked>();
    const from = group * groupSize;
    const count = room(from, groupSize);
    if (count <= 0) {
      return { titles, more: false };
    }
    const found = await take(
      index.search$('doc', match('title', text), {
        fields: ['docId', 'title'],
        highlights: marks.highlight('title'),
        pagination: { skip: from, limit: count },
        prefer,
      }),
      signal
    );
    for (const { fields, highlights } of found.nodes) {
      const id = first(fields.docId);
      if (id && notes.visible(id)) {
        const whole = notes.title(id) ?? first(fields.title);
        titles.set(id, locate(whole, marks.read(highlights?.title?.[0])));
      }
    }
    return { titles, more: found.pagination.hasMore };
  }

  const linksTo = (ids: Iterable<string>) =>
    all(match('parentFlavour', 'affine:database'), any('refDocId', ids));
  const earlier: string[] = [];
  // Group by group, as the pages before did. In the place of titles that a
  // server leaves out it gives later ones, more of them for a larger request.
  for (let i = 0; i < group; i++) {
    const { titles, more } = await readTitles(i);
    earlier.push(...titles.keys());
    if (!more) {
      break;
    }
  }

  /** Those that contain the text or link to an earlier title. */
  async function alreadyListed(ids: string[]) {
    const listed = new Set<string>();
    const queries = [content];
    for (let i = 0; i < earlier.length; i += groupSize) {
      queries.push(linksTo(earlier.slice(i, i + groupSize)));
    }
    for (const query of queries) {
      const rest = ids.filter(id => !listed.has(id));
      for (let i = 0; i < rest.length; i += groupSize) {
        const some = rest.slice(i, i + groupSize);
        const { buckets } = await take(
          index.aggregate$(
            'block',
            all(query, any('docId', some), ...inFlavours),
            'docId',
            {
              pagination: { limit: some.length, skip: 0 },
              hits: { pagination: { limit: 1 }, fields: ['docId'] },
              prefer,
            }
          ),
          signal
        );
        for (const { key } of buckets) {
          listed.add(key);
        }
      }
    }
    return listed;
  }

  while (true) {
    const { titles, more } = await readTitles(group);
    const next =
      titles.size &&
      (await add(
        all(linksTo(titles.keys()), ...scope),
        { pagination: { limit: 1, skip: 0 }, fields: ['blockId', 'refDocId'] },
        async buckets => {
          const listed = await alreadyListed(
            buckets.map(({ key }) => key).filter(wanted)
          );
          return buckets.map(({ key, score, hits }) => {
            const row = hits.nodes[0];
            const target = list(row?.fields.refDocId).find(id =>
              titles.has(id)
            );
            if (!row || !target || listed.has(key) || !wanted(key)) {
              return undefined;
            }
            return hit(
              key,
              score ?? row.score,
              { text: notes.title(key) ?? '', ranges: [] },
              first(row.fields.blockId),
              titles.get(target)
            );
          });
        }
      ));
    if (next) {
      return { items, cursor: `r${group}.${next}`, indexing };
    }
    if (!more) {
      return { items, indexing };
    }
    earlier.push(...titles.keys());
    group++;
    skip = 0;
    used = 0;
    if (items.length === limit) {
      return { items, cursor: `r${group}.0`, indexing };
    }
  }
}

const kinds: Record<string, Reference['kind']> = {
  'affine:embed-linked-doc': 'card',
  'affine:embed-synced-doc': 'embed',
  'affine:database': 'cell',
  'affine:table': 'cell',
};

function targets(value: Field) {
  return list(value).flatMap(text => {
    let ref: { docId?: unknown; blockIds?: unknown } | null;
    try {
      ref = JSON.parse(text);
    } catch {
      return [];
    }
    if (typeof ref?.docId !== 'string' || !ref.docId) {
      return [];
    }
    const targetDocId = ref.docId;
    const blocks = Array.isArray(ref.blockIds)
      ? ref.blockIds.filter(id => typeof id === 'string' && id)
      : [];
    return blocks.length
      ? blocks.map((targetBlockId: string) => ({ targetDocId, targetBlockId }))
      : [{ targetDocId }];
  });
}

/** A cursor counts rows of the index, and references within the next one. */
export async function findReferences(
  indexer: AffineIndexer,
  notes: Notes,
  { from, to, blockId, ...options }: ReferenceQuery,
  signal: AbortSignal
): Promise<ReferencePage> {
  const index = indexer as unknown as Index;
  const limit = limitOf(options.limit, 1000, 200);
  const start = position(options.cursor, /^(\d{1,9})\.(\d{1,9})$/);
  if (blockId !== undefined && to === undefined) {
    throw new PluginError('invalid', 'blockId needs the note in `to`');
  }
  let skip = Number(start?.[1] ?? 0);
  let offset = Number(start?.[2] ?? 0);
  const { complete } = await status(index, signal);
  const items: Reference[] = [];
  const query = all(
    to === undefined
      ? { type: 'exists', field: 'refDocId' }
      : match('refDocId', to),
    ...(from === undefined ? [] : [match('docId', from)])
  );
  while (true) {
    const page = await take(
      index.search$('block', query, {
        fields: ['docId', 'blockId', 'flavour', 'ref'],
        pagination: { skip, limit: referenceRows },
        prefer: 'local',
      }),
      signal
    );
    for (const { fields } of page.nodes) {
      const docId = first(fields.docId);
      const source = first(fields.blockId);
      const seen = new Set<string>();
      for (const [i, target] of targets(fields.ref).entries()) {
        const { targetDocId, targetBlockId } = target as Partial<Reference>;
        const key = JSON.stringify([targetDocId, targetBlockId]);
        if (
          seen.has(key) ||
          !docId ||
          !source ||
          !targetDocId ||
          (to !== undefined && targetDocId !== to) ||
          (blockId !== undefined && targetBlockId !== blockId) ||
          !notes.visible(docId) ||
          !notes.visible(targetDocId)
        ) {
          continue;
        }
        seen.add(key);
        if (i < offset) {
          continue;
        }
        if (items.length === limit) {
          return { items, cursor: `${skip}.${i}`, complete };
        }
        items.push({
          docId,
          blockId: source,
          targetDocId,
          ...(targetBlockId ? { targetBlockId } : {}),
          kind: kinds[first(fields.flavour) ?? ''] ?? 'link',
        });
      }
      offset = 0;
      skip++;
    }
    if (!page.nodes.length || !page.pagination.hasMore) {
      return { items, complete };
    }
  }
}

/** Fetch incoming blocks, without the native Markdown (which can include
 * labels and URLs of notes other than the two authorized endpoints). */
export function incoming(
  indexer: AffineIndexer,
  target: string,
  signal: AbortSignal
) {
  const index = indexer as unknown as Index;
  return {
    status: () => status(index, signal),
    // The server can help identify sources in battery saving mode. It
    // doesn't have the same coverage for database cells or simple tables.
    async candidates() {
      const page = await take(
        index.search$('block', all(match('refDocId', target)), {
          fields: ['docId'],
          pagination: { skip: 0, limit: 32 },
          prefer: 'remote',
        }),
        signal
      );
      return [
        ...new Set(page.nodes.map(({ fields }) => first(fields.docId))),
      ].slice(0, 8);
    },
    async batch(skip: number) {
      const page = await take(
        index.search$('block', all(match('refDocId', target)), {
          fields: [
            'docId',
            'blockId',
            'flavour',
            'content',
            'additional',
            'parentBlockId',
            'parentFlavour',
            'refDocId',
          ],
          pagination: { skip, limit: 96 },
          prefer: 'local',
        }),
        signal
      );
      return {
        more: page.pagination.hasMore,
        rows: page.nodes.map(({ fields }, i) => ({
          position: skip + i,
          docId: first(fields.docId),
          blockId: first(fields.blockId),
          matches: list(fields.refDocId).includes(target),
          content: first(fields.content),
          flavour: first(fields.flavour),
          additional: first(fields.additional),
          parentBlockId: first(fields.parentBlockId),
          parentFlavour: first(fields.parentFlavour),
        })),
      };
    },
  };
}

/** Discover only candidate IDs. The database reader resolves names, schema
 * and rows from the live document after checking current access. */
export function databaseCandidates(
  indexer: AffineIndexer,
  signal: AbortSignal,
  docId?: string
) {
  const index = indexer as unknown as Index;
  const query = all(
    match('flavour', 'affine:database'),
    ...(docId ? [match('docId', docId)] : [])
  );
  return {
    status: () => status(index, signal),
    async batch(skip: number) {
      const page = await take(
        index.search$('block', query, {
          fields: ['docId', 'blockId', 'flavour'],
          pagination: { skip, limit: 64 },
          prefer: 'local',
        }),
        signal
      );
      if (
        !Array.isArray(page.nodes) ||
        page.nodes.length > 64 ||
        (!page.nodes.length && page.pagination.hasMore)
      )
        throw new PluginError('unavailable', 'Database index unavailable');
      return {
        more: page.pagination.hasMore,
        rows: page.nodes.map(({ fields }, index) => ({
          position: skip + index,
          docId: first(fields.docId),
          blockId: first(fields.blockId),
          matches: first(fields.flavour) === 'affine:database',
        })),
      };
    },
  };
}

/** Calls back when indexing progresses, at most once a second. */
export function watchIndex(
  indexer: AffineIndexer,
  changed: (state: { indexing: boolean }) => void
) {
  const index = indexer as unknown as Index;
  let started = false;
  const subscription = index.state$.subscribe({
    next(state) {
      // The first value is the current state, not a change.
      if (started) {
        changed({
          indexing:
            !state.completed && (state.indexing > 0 || !state.errorMessage),
        });
      }
      started = true;
    },
    error: console.warn,
    complete() {},
  });
  return () => subscription.unsubscribe();
}
