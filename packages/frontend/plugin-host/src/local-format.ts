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
export type Prepared = { key: string; expected?: string | null; value?: Value };

/**
 * A batch that a page stored in one step because it might be closing. The
 * regular write deletes it. If there was none, the next page saves it.
 */
export type Journal = { version: number; batch: Prepared[] };
/** Sorts by time. */
export type JournalId = [at: number, id: string];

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
      try {
        return value.slice(0);
      } catch (cause) {
        throw new PluginError('invalid', 'The ArrayBuffer was transferred', {
          cause,
        });
      }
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

  saveJournal(id: JournalId, journal: Journal) {
    this.store.put(journal, this.reserved('journal', ...id));
  }

  deleteJournal(id: JournalId) {
    this.store.delete(this.reserved('journal', ...id));
  }

  async hasJournal(id: JournalId) {
    const key = this.reserved('journal', ...id);
    return (await read(this.store.getKey(key))) !== undefined;
  }

  /** The journals from before this one, or all of them, the oldest first. */
  async journals(before?: JournalId) {
    const range = IDBKeyRange.bound(
      this.reserved('journal'),
      this.reserved('journal', ...(before ?? [[]])),
      false,
      true
    );
    const keys = await read(this.store.getAllKeys(range));
    const values = await read<Journal[]>(this.store.getAll(range));
    return keys.map((key, index) => ({
      id: (key as [string, string, [unknown, ...JournalId]])[2].slice(
        1
      ) as JournalId,
      ...values[index],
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

  /** Add an exported record, unless this key or place is in use. */
  async add(key: string, item: Item, place: IDBValidKey) {
    const taken =
      (await read(this.store.getKey(this.key(key)))) ??
      (await read(this.store.getKey(place)));
    if (taken === undefined) {
      this.store.put(item, place);
    }
  }

  write(key: string, value: Value, old?: Item, depth = 0) {
    const revision = crypto.randomUUID();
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
    const newer = Math.max(
      0,
      ...[...parked.keys()].filter(version => version > from && version <= to)
    );
    const base = parked.get(newer)?.base;
    const touched = new Set([
      ...(await this.keys()),
      ...(newer ? await this.parkedKeys(newer) : []),
    ]);
    for (const key of touched) {
      const item = await this.item(key);
      const saved = this.reserved('parked', newer, key);
      const other: Item | undefined = newer
        ? await read(this.store.get(saved))
        : undefined;
      const unchanged = newer && item?.revision === base?.get(key);
      const [source, format] = unchanged ? [other, newer] : [item, from];
      const value =
        source && format !== to
          ? migrate(key, await this.valueOf(key, source), format)
          : undefined;
      if (item) {
        this.store.put(item, this.reserved('parked', from, key));
      }
      if (value !== undefined) {
        this.write(key, value, undefined, depth);
      } else if (source) {
        this.store.put(source, this.key(key));
      } else {
        this.store.delete(this.key(key));
      }
      if (other) {
        this.store.delete(saved);
        if (value !== undefined || !source) {
          this.forget(key, other.versions);
        }
      }
    }
    for (const version of parked.keys()) {
      if (version <= to) {
        parked.delete(version);
        // This one was emptied above.
        if (version !== newer) {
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
  async downgrade(from: number, to: number) {
    const parked = await this.parked();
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
      if (original) {
        base.set(key, original.revision);
        this.store.put(original, this.key(key));
        this.store.delete(saved);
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

  /** Whether there is such a record, perhaps in a format rolled back since. */
  private async has(key: string, version: number) {
    const places: IDBValidKey[] = [this.key(key)];
    for (const newer of (await this.parked()).keys()) {
      if (newer > version) {
        places.push(this.reserved('parked', newer, key));
      }
    }
    for (const place of places) {
      if ((await read(this.store.getKey(place))) !== undefined) {
        return true;
      }
    }
    return false;
  }

  /** Bring in the records that waited for this version of the collection. */
  async adopt(version: number, migrate?: Migrate) {
    const touched: string[] = [];
    for (const { saved, from, key } of await this.claimed()) {
      if (
        from > version ||
        (from < version && !migrate) ||
        (await this.has(key, version))
      ) {
        continue;
      }
      const item: Item = await read(this.store.get(saved));
      if (from < version && migrate) {
        const value = await this.valueOf(key, item);
        let next: Value;
        try {
          next = migrate(key, value, from);
        } catch (error) {
          // The account's own records must stay usable. A later version of
          // the plugin may be able to convert this one.
          console.warn('Could not migrate older plugin data', error);
          continue;
        }
        this.write(key, next, item, await this.depth());
      } else {
        this.store.put(item, this.key(key));
      }
      this.store.delete(saved);
      touched.push(key);
    }
    return touched;
  }
}
