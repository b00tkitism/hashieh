import { compare } from 'semver';

/**
 * What an update that this client can run does to the approved revision until
 * the user decides about it. 'pause' stops the approved revision: an old
 * approval is never an implicit pin, so the user approves the update or chooses
 * to keep the version they have. 'run' would keep it running meanwhile. Which
 * one applies is a product decision about trust, not a technical limit.
 */
export const whileUpdateWaits = 'pause' as WaitingPolicy;

export type WaitingPolicy = 'pause' | 'run';

/** The saved value of `enabled:<id>`. */
export type Decision = {
  state: 'none' | 'approved' | 'disabled' | 'removed';
  /** Which revision was approved or disabled. */
  approval?: string;
};

export function readDecision(saved: string | null | undefined): Decision {
  const approval = saved?.replace(/^disabled:/, '');
  if (saved?.startsWith('removed:')) {
    return { state: 'removed' };
  }
  if (!approval || !/^sha256:[a-f\d]{64}$/.test(approval)) {
    return { state: 'none' };
  }
  return { state: approval === saved ? 'approved' : 'disabled', approval };
}

export type Revision = {
  approval: string;
  /** Why this client can never run it, whatever else is installed. */
  issue?: string;
  /** The server marked it as one that must not run. */
  revoked?: boolean;
};

export type Choice = {
  /** `listed` is the server's revision, `saved` the one on this device. */
  run: 'listed' | 'saved';
  /**
   * - `current`: the approved revision is the listed one, or none is approved.
   * - `update`: the listed revision waits for approval and nothing runs.
   * - `waiting`: the same, but the approved revision runs meanwhile.
   * - `pinned`: the user rolled back from exactly this listed revision.
   * - `held`: the user keeps the approved revision whatever the server lists.
   * - `incompatible`: this client cannot run the listed revision.
   * - `revoked`: the server withdrew the approved revision.
   */
  why:
    | 'current'
    | 'update'
    | 'waiting'
    | 'pinned'
    | 'held'
    | 'incompatible'
    | 'revoked';
  /** What the user can change to. */
  offer?: 'update' | 'rollback';
  /** The user can choose to keep the revision on this device. */
  canHold: boolean;
};

export type RevisionState = {
  decision: Decision;
  /** `hold:<id>`: an approval that the user keeps. */
  hold?: string | null;
  /** `pin:<id>`: `<approval>:<listed approval that was rolled back>`. */
  pin?: string | null;
  listed: Revision;
  /**
   * The approved revision if it differs from the listed one, otherwise the one
   * before it. Undefined when this device no longer has its verified files.
   */
  saved?: Revision;
  policy?: WaitingPolicy;
};

/** Only a revision that the user approved, and whose files are saved, runs. */
export function chooseRevision({
  decision: { approval },
  hold,
  pin,
  listed,
  saved,
  policy = whileUpdateWaits,
}: RevisionState): Choice {
  const usable = !!saved && !saved.revoked && !saved.issue;
  if (!approval || approval === listed.approval) {
    return {
      run: 'listed',
      why: approval && listed.revoked ? 'revoked' : 'current',
      offer: approval && usable ? 'rollback' : undefined,
      canHold: false,
    };
  }
  if (saved?.approval !== approval || !usable) {
    return {
      run: 'listed',
      why: saved?.revoked ? 'revoked' : 'update',
      canHold: false,
    };
  }
  const keep = (why: Choice['why'], canHold = false): Choice => ({
    run: 'saved',
    why,
    offer: 'update',
    canHold,
  });
  if (hold === approval) {
    return keep('held');
  }
  if (pin === `${approval}:${listed.approval}`) {
    return keep('pinned', true);
  }
  if (listed.issue || listed.revoked) {
    return keep('incompatible', true);
  }
  return policy === 'run'
    ? keep('waiting', true)
    : { run: 'listed', why: 'update', canHold: true };
}

/** How a revision relates to the approved one, by version. */
export type Change = 'install' | 'enable' | 'upgrade' | 'downgrade' | 'rebuild';

export function classifyChange(from: string | undefined, to: string): Change {
  if (from === undefined) {
    return 'install';
  }
  const order = compare(to, from);
  return order > 0 ? 'upgrade' : order < 0 ? 'downgrade' : 'rebuild';
}

export const revokedIssue = 'The server withdrew this version';

/**
 * What the server revoked of this plugin, separated by spaces. The saved
 * catalog can be from before that. These are the server's own hashes, so they
 * count for every revision on this device, whichever one a window has loaded.
 */
export const revokedKey = (id: string) => `revoked:${id}`;

const withdrawnPrefix = 'withdrawn:';

/**
 * Remember in `withdrawn:<id>` that the server lists no plugin at this base URL
 * any more. The saved catalog can be from before that, for example because
 * storage was full.
 */
export function rememberWithdrawn(
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
  id: string,
  base: string,
  withdrawn: boolean
) {
  const key = withdrawnPrefix + id;
  if ((storage.getItem(key) === base) === withdrawn) {
    return;
  }
  try {
    if (withdrawn) {
      storage.setItem(key, base);
    } else {
      storage.removeItem(key);
    }
  } catch (error) {
    // Storage is full. The plugin still has to stop here.
    console.warn(error);
  }
}

/** The plugins of this catalog that the server listed no more. */
export function rememberedWithdrawn(
  storage: Pick<Storage, 'getItem'> & { keys(): string[] },
  root: string
) {
  return storage
    .keys()
    .filter(key => key.startsWith(withdrawnPrefix))
    .map(key => key.slice(withdrawnPrefix.length))
    .filter(id => storage.getItem(withdrawnPrefix + id) === `${root}${id}/`);
}

/** Remember more of them. A start that reaches the server replaces them. */
export function rememberRevoked(
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
  id: string,
  hashes: readonly string[],
  replace = false
) {
  const key = revokedKey(id);
  const before = storage.getItem(key);
  const known = replace ? [] : (before?.split(' ') ?? []);
  const next = [...new Set([...known, ...hashes])]
    .filter(hash => /^(sha256:)?[a-f\d]{64}$/.test(hash))
    .join(' ');
  try {
    if (!next) {
      storage.removeItem(key);
    } else if (next !== before) {
      storage.setItem(key, next);
    }
  } catch (error) {
    // Storage is full. They still have to stop here.
    console.warn(error);
  }
}
