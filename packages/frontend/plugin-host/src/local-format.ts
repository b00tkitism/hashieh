import { PluginError } from './errors';
import { copy, type Json } from './json';
import { assertSynchronous } from './lifetime';
import { read, type RecordKey } from './local-database';

export type Value = Json | ArrayBuffer;
export type Snapshot = { revision: string; value: Value };

/**
 * What is stored under [workspace, collection, key]. Without history the value
 * is part of the record, and so are earlier values that older hosts stored.
 * With history the record only lists its revisions, the newest first, and each
 * value has a key of its own. Saving then never writes an earlier value again.
 */
type Item = {
  revision: string;
  value?: Value;
  history: Snapshot[];
  versions?: string[];
  /** Set on the original of a claimed record that is older than its place. */
  format?: number;
};

export type Migrate = (key: string, value: Value, from: number) => Value;
export type Prefix = [workspace: string, collection: string];

/**
 * Records in another format version, kept for the plugin release that can read
 * them. `base` belongs to a newer format that a rollback set aside: the
 * revisions that the older release found then.
 */
type Parked = Map<number, { since: number; base?: Map<string, string> }>;

/** One change, detached from the plugin. Without a value it is a deletion. */
export type Prepared = {
  key: string;
  expected?: string | null;
  /**
   * What a change without `expected` may replace, if it could not be saved at
   * once. Something else is newer than the change.
   */
  base?: string | null;
  value?: Value;
  /** Chosen in advance, so a page knows it even if another one saves this. */
  revision?: string;
};

/** No record has this revision. */
const outdated = '';

/** Someone else has saved this key, so an older change must not replace it. */
export const outdate = (change: Prepared) => (change.base = outdated);

/**
 * A batch that a page stored in one step because it might be closing. The
 * regular write deletes it. If there was none, the next page saves it.
 */
export type Journal = {
  /** Or `preceded` or `givenUp`, for one without a batch. */
  version: number;
  batch: Prepared[];
  /** It did not fit newer data. Only the user can say what to do with it. */
  offered?: boolean;
};
/** The regular write came first, so the journal must not be added any more. */
const preceded = 0;
/** The user does not want the batch. Its page may still be suspended. */
const givenUp = -1;
/** Sorts by time. */
export type JournalId = [at: number, writer: string];

export type SavedJournal = Journal & {
  id: JournalId;
  /** Keys that were saved after it, with the writer that did, if any. */
  replaced: Map<string, string>;
};

/** How long a page can still be ending after one of its batches was saved. */
const endingPageMs = 60_000;

/** What of a journal is still to be saved. */
export const remaining = ({ id: [, writer], batch, replaced }: SavedJournal) =>
  batch
    .filter(({ key }) => replaced.get(key) !== writer)
    .map(change =>
      replaced.has(change.key) ? { ...change, base: outdated } : change
    );

/**
 * Browsers fetch larger records from the page after it asked to store them.
 * Chromium does from 64 KiB, and a page that ends cannot answer.
 */
const pieceSize = 30_000;
type Piece = string | ArrayBuffer;

function slices<T extends Piece>(whole: T, length: number) {
  return Array.from(
    { length: Math.ceil(length / pieceSize) },
    (_, index) => whole.slice(index * pieceSize, (index + 1) * pieceSize) as T
  );
}

function toPieces(batch: Prepared[]): Piece[] {
  const buffers: ArrayBuffer[] = [];
  const text = JSON.stringify(
    batch.map(({ value, ...change }) => {
      if (!(value instanceof ArrayBuffer)) {
        return { ...change, value };
      }
      buffers.push(...slices(value, value.byteLength));
      return { ...change, bytes: value.byteLength };
    })
  );
  return [...slices(text, text.length), ...buffers];
}

function fromPieces(pieces: Piece[]): Prepared[] {
  const buffers = pieces.filter(piece => typeof piece !== 'string');
  const text = pieces.filter(piece => typeof piece === 'string').join('');
  const batch: (Prepared & { bytes?: number })[] = JSON.parse(text || '[]');
  return batch.map(({ bytes, ...change }) => {
    if (bytes === undefined) {
      return change;
    }
    const value = new Uint8Array(bytes);
    for (let start = 0; start < bytes; start += pieceSize) {
      value.set(new Uint8Array(buffers.shift() as ArrayBuffer), start);
    }
    return { ...change, value: value.buffer };
  });
}

/** How long the records of the previous format stay after a migration. */
const keepPreviousMs = 30 * 24 * 60 * 60_000;

/**
 * Where a record from before accounts were separated waits if its collection
 * has another format version by now. Arrays sort after every string, so no
 * plugin sees these keys.
 */
export const claimedKey = (
  [workspace, collection, key]: RecordKey,
  version: number
) => [workspace, collection, [version, key]];

// Greater than every other key of a collection or workspace.
export const last = [[[]]];

export function detached(value: Value) {
  assertSynchronous(value, 'Migration');
  if (value === undefined) {
    throw new PluginError('invalid', 'A value is required');
  }
  if (value instanceof ArrayBuffer) {
    try {
      return value.slice(0);
    } catch (cause) {
      throw new PluginError('invalid', 'The ArrayBuffer was transferred', {
        cause,
      });
    }
  }
  return typeof value === 'string' ? value : copy(value);
}

/** The keys of one collection, inside one transaction. */
export class StoredCollection {
  readonly records: IDBKeyRange;

  constructor(
    private readonly store: IDBObjectStore,
    readonly prefix: Prefix
  ) {
    this.records = IDBKeyRange.bound(prefix, [...prefix, []], true, true);
  }

  // Nested arrays sort after the keys of claimed records.
  private reserved(
    kind: 'depth' | 'journal' | 'parked' | 'value',
    ...rest: IDBValidKey[]
  ) {
    return [...this.prefix, [[kind], ...rest]];
  }

  key(key: string) {
    return [...this.prefix, key];
  }

  version(): Promise<number | undefined> {
    return read(this.store.get(this.prefix));
  }

  setVersion(version: number) {
    this.store.put(version, this.prefix);
  }

  /** Undefined if the collection never kept history. */
  depth(): Promise<number | undefined> {
    return read(this.store.get(this.reserved('depth')));
  }

  setDepth(depth: number) {
    this.store.put(depth, this.reserved('depth'));
  }

  /**
   * If this id is in use, the version that is there stays. The transaction then
   * fails, but Chromium still stores the pieces if the page has ended.
   */
  addJournal(id: JournalId, { version, batch, offered }: Journal) {
    this.store.add(
      offered ? { version } : version,
      this.reserved('journal', ...id)
    );
    for (const [index, piece] of toPieces(batch).entries()) {
      this.store.put(piece, this.reserved('journal', ...id, index));
    }
  }

  /** Nobody can add this journal later. */
  precedeJournal(id: JournalId) {
    this.deleteJournal(id);
    this.store.put(preceded, this.reserved('journal', ...id));
  }

  giveUpJournal(id: JournalId) {
    this.deleteJournal(id);
    this.store.put(givenUp, this.reserved('journal', ...id));
  }

  offerJournal({ id, version }: SavedJournal) {
    this.store.put({ version }, this.reserved('journal', ...id));
  }

  /** Delete what nobody needs, or only a page that has certainly ended. */
  expireJournal(journal: SavedJournal) {
    const { id, version } = journal;
    const age = Date.now() - id[0];
    if (
      version > 0
        ? !remaining(journal).length
        : age > (version === preceded ? endingPageMs : keepPreviousMs)
    ) {
      this.deleteJournal(id);
    }
  }

  /** `writer` is saving these keys. What the journal has for them is older. */
  replaceInJournal(journal: SavedJournal, keys: Set<string>, writer = '') {
    const { batch, id, replaced } = journal;
    for (const { key } of batch) {
      if (keys.has(key) && replaced.get(key) !== id[1]) {
        replaced.set(key, writer);
        this.store.put({ writer }, this.reserved('journal', ...id, key));
      }
    }
  }

  /** Add a journal of another collection, unless it is known here. */
  async copyJournal(journal: SavedJournal, taken?: Set<string>) {
    if (journal.version > 0 && !(await this.hasJournal(journal.id))) {
      const copy = { ...journal, batch: remaining(journal) };
      this.addJournal(journal.id, copy);
      if (taken) {
        this.replaceInJournal({ ...copy, replaced: new Map() }, taken);
      }
    }
  }

  deleteJournal(id: JournalId) {
    this.store.delete(
      IDBKeyRange.bound(
        this.reserved('journal', ...id),
        this.reserved('journal', ...id, [])
      )
    );
  }

  async hasJournal(id: JournalId) {
    const key = this.reserved('journal', ...id);
    return (await read(this.store.getKey(key))) !== undefined;
  }

  /** The oldest first. */
  async journals(): Promise<SavedJournal[]> {
    const range = IDBKeyRange.bound(
      this.reserved('journal'),
      this.reserved('journal', []),
      false,
      true
    );
    const keys = await read(this.store.getAllKeys(range));
    if (!keys.length) {
      return [];
    }
    const values = await read<unknown[]>(this.store.getAll(range));
    const found: (Omit<SavedJournal, 'batch'> & { pieces: Piece[] })[] = [];
    for (const [index, key] of keys.entries()) {
      const [, at, writer, part] = (
        key as [string, string, [unknown, ...JournalId, (number | string)?]]
      )[2];
      const value = values[index];
      if (part === undefined) {
        const offered = typeof value !== 'number';
        const { version } = offered
          ? (value as { version: number })
          : { version: value };
        const id: JournalId = [at, writer];
        found.push({ id, version, offered, pieces: [], replaced: new Map() });
      } else if (typeof part === 'number') {
        found.at(-1)?.pieces.push(value as Piece);
      } else {
        const { writer } = value as { writer: string };
        found.at(-1)?.replaced.set(part, writer);
      }
    }
    return found.map(({ pieces, ...journal }) => ({
      ...journal,
      batch: fromPieces(pieces),
    }));
  }

  async keys(range = this.records, limit?: number) {
    const keys = await read(this.store.getAllKeys(range, limit));
    return keys.map(key => (key as string[])[2]);
  }

  item(key: string): Promise<Item | undefined> {
    return read(this.store.get(this.key(key)));
  }

  private async valueOf(key: string, item: Item): Promise<Value> {
    return item.versions
      ? read(this.store.get(this.reserved('value', key, item.revision)))
      : (item.value as Value);
  }

  async snapshot(key: string): Promise<Snapshot | undefined> {
    const item = await this.item(key);
    return (
      item && { revision: item.revision, value: await this.valueOf(key, item) }
    );
  }

  async history(key: string, item?: Item): Promise<Snapshot[]> {
    item ??= await this.item(key);
    const history: Snapshot[] = [];
    for (const revision of item?.versions?.slice(1) ?? []) {
      const saved = this.reserved('value', key, revision);
      history.push({ revision, value: await read(this.store.get(saved)) });
    }
    return item?.versions ? history : (item?.history ?? []);
  }

  /** Every record with its value and history, not depending on other keys. */
  async export() {
    const items: { key: RecordKey; item: Item }[] = [];
    for (const key of await this.keys()) {
      const item = await this.item(key);
      if (item) {
        items.push({
          key: [...this.prefix, key],
          item: {
            revision: item.revision,
            value: await this.valueOf(key, item),
            history: await this.history(key, item),
          },
        });
      }
    }
    return items;
  }

  /** Everything in the collection, with keys that do not name it. */
  async entries() {
    const range = IDBKeyRange.bound(this.prefix, [...this.prefix, last]);
    const keys = await read(this.store.getAllKeys(range));
    const values = await read<unknown[]>(this.store.getAll(range));
    return keys.map((key, index) => ({
      key: (key as IDBValidKey[]).slice(2),
      value: values[index],
    }));
  }

  /** Fill an empty collection from another one. */
  addEntries(entries: Awaited<ReturnType<StoredCollection['entries']>>) {
    for (const { key, value } of entries) {
      this.store.put(value, [...this.prefix, ...key]);
    }
  }

  /** Add exported records, except where the key or the place is in use. */
  async add(
    items: Awaited<ReturnType<StoredCollection['export']>>,
    place: (key: RecordKey) => IDBValidKey
  ) {
    const taken = await this.taken();
    for (const { key: source, item } of items) {
      const key = source[2];
      const target = place([...this.prefix, key]);
      if (
        !taken.has(key) &&
        (await read(this.store.getKey(target))) === undefined
      ) {
        this.store.put(item, target);
      }
    }
  }

  write(
    key: string,
    value: Value,
    old?: Item,
    depth = 0,
    revision: string = crypto.randomUUID()
  ) {
    if (depth) {
      const versions = [revision, ...this.separate(key, old, depth)];
      this.store.put(value, this.reserved('value', key, revision));
      this.forget(key, versions.splice(depth + 1));
      this.store.put({ revision, history: [], versions }, this.key(key));
    } else {
      this.store.put({ revision, value, history: [] }, this.key(key));
      this.forget(key, old?.versions);
    }
    return revision;
  }

  delete(key: string, old?: Item) {
    this.store.delete(this.key(key));
    this.forget(key, old?.versions);
  }

  /** Delete the collection and everything kept for it. */
  drop() {
    this.store.delete(
      IDBKeyRange.bound(this.prefix, [...this.prefix, last], false, true)
    );
  }

  /** Give the values inside a record keys of their own, once. */
  private separate(key: string, old: Item | undefined, depth: number) {
    if (!old || old.versions) {
      return old?.versions ?? [];
    }
    return [{ revision: old.revision, value: old.value }, ...old.history]
      .slice(0, depth)
      .map(({ revision, value }) => {
        this.store.put(value, this.reserved('value', key, revision));
        return revision;
      });
  }

  private forget(key: string, revisions: readonly string[] = []) {
    for (const revision of revisions) {
      this.store.delete(this.reserved('value', key, revision));
    }
  }

  private async parked(): Promise<Parked> {
    return (await read(this.store.get(this.reserved('parked')))) ?? new Map();
  }

  private saveParked(parked: Parked) {
    const key = this.reserved('parked');
    if (parked.size) {
      this.store.put(parked, key);
    } else {
      this.store.delete(key);
    }
  }

  private async parkedKeys(version: number) {
    const keys = await read(
      this.store.getAllKeys(
        IDBKeyRange.bound(
          this.reserved('parked', version),
          this.reserved('parked', version, [])
        )
      )
    );
    return keys.map(key => (key as [string, string, string[]])[2][2]);
  }

  private async discard(version: number) {
    for (const key of await this.parkedKeys(version)) {
      const saved = this.reserved('parked', version, key);
      const item: Item = await read(this.store.get(saved));
      this.forget(key, item.versions);
      this.store.delete(saved);
    }
  }

  /**
   * Convert the collection to a newer format. The originals stay for a while,
   * so an update that goes wrong can be rolled back. If this follows such a
   * rollback, records that nobody changed since continue where the newer
   * release left them, and the others are converted again.
   */
  async upgrade(from: number, to: number, migrate: Migrate) {
    const parked = await this.parked();
    const depth = await this.depth();
    const newer = [...parked.keys()]
      .filter(version => version > from && version <= to)
      .sort((a, b) => a - b);
    const touched = new Set(await this.keys());
    for (const version of newer) {
      for (const key of await this.parkedKeys(version)) {
        touched.add(key);
      }
    }
    for (const key of touched) {
      const item = await this.item(key);
      let source = item;
      let format = from;
      // Each format was set aside for the one below it.
      const others: { saved: IDBValidKey; other?: Item }[] = [];
      for (const version of newer) {
        const saved = this.reserved('parked', version, key);
        const other: Item | undefined = await read(this.store.get(saved));
        others.push({ saved, other });
        if (source?.revision === parked.get(version)?.base?.get(key)) {
          source = other;
          format = version;
        }
      }
      const value =
        source && format !== to
          ? migrate(key, await this.valueOf(key, source), format)
          : undefined;
      if (item) {
        this.store.put(item, this.reserved('parked', from, key));
      }
      let revision = source?.revision;
      if (value !== undefined) {
        revision = this.write(key, value, undefined, depth);
      } else if (source) {
        this.store.put(source, this.key(key));
      } else {
        this.store.delete(this.key(key));
      }
      for (const { saved, other } of others) {
        this.store.delete(saved);
        if (other !== source || value !== undefined) {
          this.forget(key, other?.versions);
        }
      }
      // Converting a record is no edit to a format that is newer still.
      for (const [version, { base }] of parked) {
        if (version > to && source && base?.get(key) === source.revision) {
          base.set(key, revision as string);
        }
      }
    }
    for (const version of parked.keys()) {
      if (version <= to) {
        parked.delete(version);
        // The newer ones were emptied above.
        if (!newer.includes(version)) {
          await this.discard(version);
        }
      }
    }
    parked.set(from, { since: Date.now() });
    this.saveParked(parked);
    return touched;
  }

  /**
   * Return to a format that a migration left behind, for the older release
   * after a rollback. Undefined if its records are gone or never existed.
   */
  async downgrade(from: number, to: number, migrate?: Migrate) {
    const parked = await this.parked();
    const depth = await this.depth();
    if (!parked.has(to)) {
      return undefined;
    }
    const base = new Map<string, string>();
    const touched = new Set([
      ...(await this.keys()),
      ...(await this.parkedKeys(to)),
    ]);
    for (const key of touched) {
      const item = await this.item(key);
      const saved = this.reserved('parked', to, key);
      const original: Item | undefined = await read(this.store.get(saved));
      if (item) {
        this.store.put(item, this.reserved('parked', from, key));
      }
      this.store.delete(saved);
      if (original?.format !== undefined) {
        const value = await this.convertClaimed(
          key,
          original,
          original.format,
          migrate
        );
        if (value === undefined) {
          this.store.delete(this.key(key));
        } else {
          base.set(key, this.write(key, value, undefined, depth));
        }
      } else if (original) {
        base.set(key, original.revision);
        this.store.put(original, this.key(key));
      } else {
        this.store.delete(this.key(key));
      }
    }
    parked.delete(to);
    parked.set(from, { since: Date.now(), base });
    this.saveParked(parked);
    return touched;
  }

  /** Delete the originals of an old migration. */
  async expire(current: number) {
    const parked = await this.parked();
    // Records in a newer format are the only copy of what was written there.
    const old = [...parked].filter(
      ([version, { since }]) =>
        version < current && Date.now() - since > keepPreviousMs
    );
    for (const [version] of old) {
      parked.delete(version);
      await this.discard(version);
    }
    if (old.length) {
      this.saveParked(parked);
    }
  }

  /** The records that claimedKey() set aside, newest format first. */
  private async claimed() {
    const range = IDBKeyRange.bound(
      [...this.prefix, []],
      [...this.prefix, [[]]],
      true,
      true
    );
    const keys = await read(this.store.getAllKeys(range));
    return keys.reverse().map(saved => {
      const [from, key] = (saved as [string, string, [number, string]])[2];
      return { saved, from, key };
    });
  }

  /** A deleted key must not come back from a record that still waits. */
  async deleteClaimed(deleted: ReadonlySet<string>) {
    for (const { saved, key } of deleted.size ? await this.claimed() : []) {
      if (deleted.has(key)) {
        this.store.delete(saved);
      }
    }
  }

  /**
   * The keys with a record, perhaps in a newer format that a rollback set
   * aside. Nothing from another place may take them.
   */
  async taken() {
    const taken = new Set(await this.keys());
    const version = await this.version();
    for (const newer of (await this.parked()).keys()) {
      if (version !== undefined && newer > version) {
        for (const key of await this.parkedKeys(newer)) {
          taken.add(key);
        }
      }
    }
    return taken;
  }

  /** Undefined if this release cannot convert the record. */
  private async convertClaimed(
    key: string,
    item: Item,
    from: number,
    migrate?: Migrate
  ) {
    const value = await this.valueOf(key, item);
    try {
      return migrate?.(key, value, from);
    } catch (error) {
      // The account's own records must stay usable. A later version of the
      // plugin may be able to convert this one.
      console.warn('Could not migrate older plugin data', error);
      return undefined;
    }
  }

  /**
   * Bring in the records that waited for this version of the collection. As in
   * upgrade(), an original that is converted stays for a rollback.
   */
  async adopt(version: number, migrate?: Migrate) {
    const touched: string[] = [];
    const claimed = await this.claimed();
    if (!claimed.length) {
      return touched;
    }
    const taken = await this.taken();
    const depth = await this.depth();
    const older = [...(await this.parked()).keys()].find(
      parked => parked < version
    );
    for (const { saved, from, key } of claimed) {
      if (from > version || (from < version && !migrate) || taken.has(key)) {
        continue;
      }
      const item: Item = await read(this.store.get(saved));
      if (from < version) {
        const value = await this.convertClaimed(key, item, from, migrate);
        if (value === undefined) {
          continue;
        }
        if (older !== undefined && from <= older) {
          const original = this.reserved('parked', older, key);
          // The account's own original comes first.
          if ((await read(this.store.getKey(original))) === undefined) {
            this.store.put(
              from === older ? item : { ...item, format: from },
              original
            );
          }
        }
        this.write(key, value, undefined, depth);
      } else {
        this.store.put(item, this.key(key));
      }
      this.store.delete(saved);
      taken.add(key);
      touched.push(key);
    }
    return touched;
  }
}
