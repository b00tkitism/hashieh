import { whileReplacingIndex } from './catalog-lock';
import { offline, transact } from './resource';

/** 404 and 410 mean that the server withdrew the catalog. */
type Index = string | 404 | 410;

type Record = {
  /** Undefined if nothing is saved, or if it cannot be read back. */
  value?: Index;
  /** When the server answered with this catalog. Windows share this clock. */
  fetched: number;
  /**
   * The server's own catalog, if `value` still has previous entries of plugins
   * whose new manifests are missing.
   */
  latest?: string;
};

export type SavedIndex = Record & {
  /** Differs for every save. Earlier hosts saved none. */
  id?: string;
  /** The browser cannot return the record or its text, for now or for good. */
  unreadable?: boolean;
};

function getRecord(url: string) {
  return transact<SavedIndex>('readonly', files => files.get(url));
}

export async function savedIndex(
  url: string,
  limit: number
): Promise<SavedIndex> {
  let saved: SavedIndex | undefined;
  try {
    saved = await getRecord(url);
  } catch (error) {
    console.warn(error);
    return { fetched: 0, unreadable: true };
  }
  if (!saved) {
    return { fetched: 0 };
  }
  const { id, fetched, latest } = saved;
  let value: Index | undefined;
  try {
    const index = await offline(url, limit, saved);
    value = index instanceof Blob ? await index.text() : index;
  } catch {
    return { id, fetched: 0, unreadable: true };
  }
  return { id, value, fetched: fetched ?? 0, latest };
}

/**
 * Replace the saved catalog with what `decide` returns, if anything. Another
 * window may save one at the same time, so each save must follow the record it
 * was decided from. Returns the ID of the new record.
 */
export async function updateIndex(
  url: string,
  limit: number,
  decide: (current: SavedIndex) => Promise<Record | undefined>
) {
  // Every repetition means that another window saved its catalog.
  for (let attempt = 0; attempt < 10; attempt++) {
    const current = await savedIndex(url, limit);
    const next = await decide(current);
    if (!next) {
      return;
    }
    if (current.unreadable) {
      await removeUnreadable(url);
    }
    const id = crypto.randomUUID();
    if (await replace(url, limit, current.id, { ...next, id })) {
      return id;
    }
  }
  throw new Error('The saved plugin catalog keeps changing');
}

/**
 * A failed read ends its transaction, so a record that cannot be read cannot be
 * compared and replaced in one. Delete it first, unless another window already
 * replaced it.
 */
function removeUnreadable(url: string) {
  return whileReplacingIndex(async () => {
    try {
      await getRecord(url);
    } catch {
      await transact('readwrite', files => files.delete(url));
    }
  });
}

async function replace(
  url: string,
  limit: number,
  expected: string | undefined,
  { value, ...record }: SavedIndex
) {
  let next: object = { ...record, status: value };
  if (typeof value === 'string') {
    const blob = new Blob([value]);
    if (blob.size > limit) {
      throw new Error('Plugin catalog too large');
    }
    const bytes = await blob.arrayBuffer();
    next = { ...record, bytes, type: 'application/json' };
  }
  let replaced = false;
  let failure: unknown;
  await transact('readwrite', files => {
    const saved = files.get(url);
    saved.onsuccess = () => {
      if (saved.result?.id !== expected) {
        return;
      }
      try {
        files.put(next, url);
        replaced = true;
      } catch (error) {
        // Throwing here would hide the reason.
        failure = error;
      }
    };
    return saved;
  });
  if (failure) {
    throw failure;
  }
  return replaced;
}
