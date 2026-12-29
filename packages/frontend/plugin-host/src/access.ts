import type { Subscription } from 'rxjs';

import type { GuardService } from '../../core/src/modules/permissions';
import { affineWorkspace } from './affine-workspace';
import { isRefusal } from './delivery';
import type { Host } from './host';
import { answered, patience } from './read-permission';
import type { Access, Workspace, WorkspaceBinding } from './workspace';

// Ask again when an older answer is used. The server announces new rights to
// one note only to those who listen and can read it, so for others this limits
// how long an old answer lasts.
const freshFor = 60_000;
// The same when the user comes back to the window.
const freshOnReturn = 10_000;
const firstRetry = 1000;
const slowestRetry = 30_000;

const level = (allowed: boolean | undefined): Access =>
  allowed === undefined ? 'unknown' : allowed ? 'allowed' : 'denied';

/**
 * Ask about a note that can be so new that the server does not have it yet.
 * Only members notice: for an owner or admin the app does not ask at all.
 */
async function onceArrived<T>(ask: () => Promise<T>) {
  const end = Date.now() + patience;
  for (let wait = 200; ; wait *= 2) {
    try {
      return await ask();
    } catch (error) {
      const name =
        error && typeof error === 'object'
          ? (error as { name?: unknown }).name
          : undefined;
      if (name !== 'DOC_NOT_FOUND' || Date.now() + wait >= end) {
        throw error;
      }
    }
    await new Promise(resolve => setTimeout(resolve, wait));
  }
}

/** A note whose changes the server refused. They stay on this device. */
type Refused = {
  /** The server has said since what the user may do. */
  asked: boolean;
  /** Tried again since the last news about the rights. */
  tried: boolean;
};

/** Only owners and admins have this right. */
const manage = 'Workspace_Properties_Update';

/** What to ask first. The server announced something about this one note. */
const announced = 0;
/** Something holds on to the answer, such as a handle that can write. */
const held = 1;
/** Only read once, or no longer in use. There can be thousands of these. */
const background = 2;

// Notes to ask about, in order of urgency. Undefined stands for the workspace.
class AskQueue {
  private readonly tiers = [announced, held, background].map(
    () => new Set<string | undefined>()
  );

  has(id: string | undefined) {
    return this.tiers.some(tier => tier.has(id));
  }

  /** Can move an ID ahead, but never back. */
  add(id: string | undefined, urgency: number) {
    const current = this.tiers.findIndex(tier => tier.has(id));
    if (current === -1 || current > urgency) {
      this.delete(id);
      this.tiers[urgency].add(id);
    }
  }

  delete(id: string | undefined) {
    this.tiers.forEach(tier => tier.delete(id));
  }

  /** Let others go first, so that one bad note cannot hold them up. */
  postpone(id: string | undefined) {
    const current = this.tiers.findIndex(tier => tier.has(id));
    this.delete(id);
    this.tiers[Math.min(current + 1, background)].add(id);
  }

  next() {
    for (const tier of this.tiers) {
      const first = tier.values().next();
      if (!first.done) {
        return { id: first.value };
      }
    }
    return;
  }
}

// The rights of the user in one open cloud workspace. The answers themselves
// live in GuardService, shared with the app. This decides when to ask.
class AccessTracker {
  // Undefined stands for the workspace itself.
  private readonly checked = new Map<string | undefined, number>();
  private readonly pending = new Map<
    string | undefined,
    { since: number; answer: Promise<boolean> }
  >();
  /** To ask one after the other. A question without an answer stays here. */
  private readonly queue = new AskQueue();
  /** The notes that plugins have used or anyone has asked about. */
  private readonly used = new Set<string>();
  /** Answers from before the user got a different role. */
  private readonly outdated = new Set<string>();
  /** Answers since the user was removed from the workspace. */
  private readonly answeredOutside = new Set<string>();
  private readonly watched = new Map<string, number>();
  /** Notices from the server about watched notes. */
  private readonly notices = new Map<string, Subscription>();
  private readonly denied = new Set<string>();
  /** Of the watched notes. */
  private readonly refused = new Map<string, Refused>();
  private readonly syncing = new Map<string, () => void>();
  private readonly subscriptions: { unsubscribe(): void }[];
  private retryIn = firstRetry;
  private timer?: ReturnType<typeof setTimeout>;
  private recheckIn = firstRetry;
  private recheckTimer?: ReturnType<typeof setTimeout>;
  private noticedAt = 0;
  /** A notice came that the current round does not cover. */
  private noticed = false;
  /** Watched notes that the current round still has to ask about. */
  private readonly roundLeft = new Set<string>();
  /** Questions on their way that can be from before a notice. */
  private readonly repeat = new Set<string>();
  private round = 0;
  private rights?: string;
  private draining = false;
  private disposed = false;

  constructor(
    private readonly guard: GuardService,
    private readonly binding: WorkspaceBinding,
    private readonly workspace: Workspace
  ) {
    this.subscriptions = [
      guard.answered$.subscribe(this.answered),
      guard.roleChecked$.subscribe(this.roleChecked),
    ];
    globalThis.addEventListener?.('online', this.reconnected);
    globalThis.addEventListener?.('focus', this.returned);
    this.request(undefined);
  }

  known(id: string): { read: Access; write: Access } {
    if (this.isOutside() && !this.answeredOutside.has(id)) {
      // Someone outside can still have public notes, but only the server knows.
      return { read: 'denied', write: 'denied' };
    }
    return {
      read: level(this.guard.known('Doc_Read', id)),
      write: this.outdated.has(id)
        ? 'unknown'
        : level(this.guard.known('Doc_Update', id)),
    };
  }

  knownCopy(id: string): Access {
    return this.outdated.has(id)
      ? 'unknown'
      : level(this.guard.known('Doc_Copy', id));
  }

  /** What is known, for a caller who relies on it. */
  use(id: string) {
    this.used.add(id);
    const access = this.known(id);
    // Callers stop at a refusal, and nothing tells them that a grant ended.
    // The rights of an admin come from the role.
    if (access.read !== 'unknown' && !this.isAdmin()) {
      this.refresh(id, background);
    }
    return access;
  }

  /** Always asks, and rejects if there is no answer. */
  canRead(id: string) {
    return onceArrived(() => this.guard.confirm('Doc_Read', id));
  }

  /** Only operations that accept cached decisions may use the last answer. */
  async may(action: string, id?: string, mode?: 'fresh') {
    // The guard types the ID by the action, which is only known by the caller.
    const guard = this.guard as unknown as {
      can(action: string, id?: string): Promise<boolean>;
      confirm(action: string, id?: string): Promise<boolean>;
      known(action: string, id?: string): boolean | undefined;
    };
    if (mode === 'fresh') return onceArrived(() => guard.confirm(action, id));
    const { signal } = new AbortController();
    const allowed =
      action === manage
        ? await this.manages()
        : await answered(signal, () =>
            onceArrived(() => guard.can(action, id))
          );
    return allowed ?? guard.known(action, id);
  }

  /**
   * Whether the user is an owner or admin right now, or undefined without an
   * answer. The role that this page knows can be from before somebody else got
   * it. With `patient`, a slow server gets as long as the app gives a request.
   */
  manages(patient = false) {
    const ask = () => this.guard.confirm(manage);
    return patient
      ? ask().catch(() => undefined)
      : answered(new AbortController().signal, ask);
  }

  /** Ask in the background, unless the answer is recent or on its way. */
  refresh(id: string | undefined, urgency = held) {
    if (this.disposed) {
      return;
    }
    if (id !== undefined) {
      this.used.add(id);
    }
    if (this.queue.has(id)) {
      // Its turn comes, unless the server cannot be reached.
      this.queue.add(id, urgency);
    } else if (
      !this.pending.has(id) &&
      Date.now() - (this.checked.get(id) ?? 0) >= freshFor
    ) {
      this.enqueue([id], urgency);
    }
  }

  /** Keep the answer current even if nobody uses the note. */
  watch(id: string) {
    this.watched.set(id, (this.watched.get(id) ?? 0) + 1);
    this.refresh(id);
    this.listen(id);
    this.followSync(id);
    return () => {
      const count = this.watched.get(id) ?? 0;
      if (count > 1) {
        this.watched.set(id, count - 1);
      } else {
        this.watched.delete(id);
        this.leaveRound(id);
        this.notices.get(id)?.unsubscribe();
        this.notices.delete(id);
        this.syncing.get(id)?.();
      }
    };
  }

  /** Wait for a first answer, but not behind a server that has stopped. */
  async settle(id: string) {
    this.used.add(id);
    if (this.known(id).write !== 'unknown') {
      this.refresh(id);
      return;
    }
    const now = Date.now();
    const stalled = [...this.pending.values()].some(
      ({ since }) => now - since >= patience
    );
    const answer = this.ask(id);
    if (!stalled) {
      await answer;
    }
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
    clearTimeout(this.recheckTimer);
    globalThis.removeEventListener?.('online', this.reconnected);
    globalThis.removeEventListener?.('focus', this.returned);
    for (const subscription of [
      ...this.subscriptions,
      ...this.notices.values(),
    ]) {
      subscription.unsubscribe();
    }
    this.notices.clear();
    this.syncing.forEach(stop => stop());
  }

  // The server refuses this for a note that the user cannot read. The rights
  // of an admin come from the role.
  private listen(id: string) {
    if (
      !this.watched.has(id) ||
      this.notices.get(id)?.closed === false ||
      this.isAdmin() ||
      this.known(id).read !== 'allowed'
    ) {
      return;
    }
    this.notices.set(
      id,
      this.guard.watchDoc(id).subscribe(() => {
        this.news(id);
        this.enqueue([id], announced);
      })
    );
  }

  // The app stops syncing a note once the server refuses a change to it, also
  // when the user gets the right back. Then this tries again.
  private followSync(id: string) {
    const { doc } = this.workspace.engine;
    if (this.syncing.has(id) || !doc.docState$) {
      return;
    }
    const subscription = doc.docState$(id).subscribe(state => {
      if (!isRefusal(state.syncErrorName)) {
        if (state.synced) {
          this.refused.delete(id);
        }
      } else if (!this.refused.has(id)) {
        // The rights are not what they were, and nobody may have said so.
        this.refused.set(id, { asked: false, tried: false });
        this.askAgain(id);
      }
    });
    this.syncing.set(id, () => {
      subscription.unsubscribe();
      this.syncing.delete(id);
      this.refused.delete(id);
    });
  }

  private news(id: string) {
    const refused = this.refused.get(id);
    if (refused) {
      refused.asked = refused.tried = false;
    }
  }

  private askAgain(id: string) {
    if (this.pending.has(id)) {
      this.repeat.add(id);
    } else {
      this.checked.delete(id);
      this.enqueue([id], announced);
    }
  }

  /** Once for each news, so that a server that still refuses is left alone. */
  private sendRefused() {
    for (const [id, refused] of this.refused) {
      const { write } = this.known(id);
      if (write === 'denied') {
        refused.tried = false;
      } else if (write === 'allowed' && refused.asked && !refused.tried) {
        refused.tried = true;
        const release = this.workspace.engine.doc.addPriority?.(id, 1);
        // The app's sync runs in a worker, which has to see the request.
        setTimeout(() => release?.(), firstRetry);
      }
    }
  }

  private isOutside() {
    return this.guard.known('Workspace_Read') === false;
  }

  private isAdmin() {
    return this.guard.known('Workspace_Settings_Update') === true;
  }

  private request(id: string | undefined) {
    this.ask(id).catch(console.warn);
  }

  // Gives false without an answer, and asks again later. Never rejects.
  private ask(id: string | undefined): Promise<boolean> {
    const running = this.pending.get(id);
    if (running) {
      return running.answer;
    }
    const { round } = this;
    const request: Promise<unknown> =
      id === undefined
        ? Promise.all([
            this.guard.can('Workspace_Read'),
            this.guard.can('Doc_Update', this.workspace.id),
          ])
        : this.guard.can('Doc_Update', id);
    const answer = request.then(
      () => {
        this.pending.delete(id);
        if (this.disposed) {
          return true;
        }
        this.settled(id);
        if (id === undefined) {
          this.compareRights();
        }
        const repeat = id !== undefined && this.repeat.delete(id);
        const refused = id !== undefined && this.refused.get(id);
        if (refused && !repeat) {
          refused.asked = true;
        }
        if (repeat || round !== this.round) {
          // Something changed meanwhile, so this can be the previous answer.
          this.checked.delete(id);
          if (this.needed(id)) {
            this.request(id);
          }
        }
        this.retryIn = firstRetry;
        // For an admin nothing was sent, and nothing else reports an answer.
        this.changed();
        return true;
      },
      () => {
        this.pending.delete(id);
        this.queue.postpone(id);
        if (id !== undefined) {
          this.leaveRound(id);
        }
        this.schedule();
        return false;
      }
    );
    this.pending.set(id, { since: Date.now(), answer });
    return answer;
  }

  private settled(id: string | undefined) {
    this.checked.set(id, Date.now());
    this.queue.delete(id);
    if (id !== undefined) {
      this.outdated.delete(id);
      this.leaveRound(id);
    }
  }

  private needed(id: string | undefined) {
    return id === undefined || this.used.has(id) || this.denied.has(id);
  }

  private schedule() {
    if (this.disposed || this.timer !== undefined) {
      return;
    }
    this.timer = setTimeout(this.retry, this.retryIn);
    this.retryIn = Math.min(this.retryIn * 2, slowestRetry);
  }

  private enqueue(ids: Iterable<string | undefined>, urgency: number) {
    for (const id of ids) {
      this.queue.add(id, urgency);
    }
    this.drain().catch(console.warn);
  }

  // One at a time, stopping at the first failure. While offline this is a
  // single request per round, however many notes are waiting.
  private async drain() {
    if (this.draining) {
      return;
    }
    this.draining = true;
    try {
      for (
        let next = this.queue.next();
        next && !this.disposed;
        next = this.queue.next()
      ) {
        const { id } = next;
        if (id !== undefined && !this.binding.hasDocument(id)) {
          this.queue.delete(id);
          this.outdated.delete(id);
          this.leaveRound(id);
        } else if (!(await this.ask(id))) {
          return;
        }
      }
    } finally {
      this.draining = false;
    }
  }

  private readonly retry = () => {
    this.timer = undefined;
    this.drain().catch(console.warn);
  };

  private readonly reconnected = () => {
    clearTimeout(this.timer);
    this.retryIn = firstRetry;
    this.retry();
  };

  // Someone else can have changed the rights while the user was there, and the
  // server does not tell those who could not read the note.
  private readonly returned = () => {
    const isOld = (id: string | undefined) =>
      Date.now() - (this.checked.get(id) ?? 0) >= freshOnReturn;
    const old = [undefined, ...this.watched.keys()].filter(isOld);
    old.forEach(id => id !== undefined && this.news(id));
    this.enqueue(old, held);
  };

  private readonly answered = (id: string | undefined) => {
    if (id === this.workspace.id) {
      // This belongs to the question about the workspace.
      this.changed();
      return;
    }
    this.settled(id);
    if (id === undefined) {
      this.compareRights();
    } else {
      this.used.add(id);
      if (this.isOutside()) {
        this.answeredOutside.add(id);
      }
      this.updateDenied(id);
      this.listen(id);
      if (this.known(id).read === 'allowed' && this.isOutside()) {
        // The user can be back in the workspace. Nothing announces that.
        this.refresh(undefined);
      }
    }
    this.changed();
  };

  private readonly roleChecked = (changed: boolean) => {
    if (!changed) {
      this.recheck();
      return;
    }
    this.round++;
    this.refused.forEach((_, id) => this.news(id));
    for (const id of this.denied) {
      this.updateDenied(id);
    }
    this.checked.clear();
    this.recheckIn = firstRetry;
    this.startRound();
    for (const id of this.denied) {
      this.queue.add(id, background);
    }
    // Before the server answers, so that a demoted user cannot write.
    this.changed();
  };

  // The server also sends such a notice after every upload by anyone in the
  // workspace, and never because of the rights to a single note. So only check
  // what someone watches, and wait longer and longer until the stream ends.
  private recheck() {
    const now = Date.now();
    if (now - this.noticedAt > slowestRetry) {
      this.recheckIn = firstRetry;
    }
    this.noticedAt = now;
    if (this.roundLeft.size || this.recheckTimer !== undefined) {
      this.noticed = true;
    } else {
      this.startRound();
    }
  }

  private startRound() {
    clearTimeout(this.recheckTimer);
    this.recheckTimer = undefined;
    this.noticed = false;
    for (const id of this.watched.keys()) {
      this.checked.delete(id);
      if (this.pending.has(id)) {
        this.repeat.add(id);
      } else {
        this.roundLeft.add(id);
        this.queue.add(id, held);
      }
    }
    if (!this.roundLeft.size) {
      this.endRound();
    }
    // One change of role can arrive in two steps.
    queueMicrotask(() => {
      if (this.disposed) {
        return;
      }
      this.request(undefined);
      this.drain().catch(console.warn);
    });
  }

  private leaveRound(id: string) {
    if (this.roundLeft.delete(id) && !this.roundLeft.size) {
      this.endRound();
    }
  }

  // The pause starts here, so a slow server is not asked without end.
  private endRound() {
    if (this.disposed) {
      return;
    }
    clearTimeout(this.recheckTimer);
    this.recheckTimer = setTimeout(() => {
      this.recheckTimer = undefined;
      if (this.noticed) {
        this.startRound();
      }
    }, this.recheckIn);
    this.recheckIn = Math.min(this.recheckIn * 2, slowestRetry);
  }

  // Nothing says which role a user has below admin, or that it changed. What
  // the user may do in the workspace shows it. Rights to notes follow from it.
  private compareRights() {
    const previous = this.rights;
    this.rights = JSON.stringify([
      // Only a member has this one, and only an admin has the next.
      this.guard.known('Workspace_Read'),
      this.guard.known('Workspace_Settings_Update'),
      this.guard.known('Workspace_CreateDoc'),
      this.guard.known(manage),
    ]);
    const outside = this.isOutside();
    if (!outside) {
      this.answeredOutside.clear();
    }
    if (this.isAdmin()) {
      // Every note is allowed now, without asking.
      this.outdated.clear();
      return;
    }
    // The first answer is no change, unless the user was just removed.
    if (previous === this.rights || (previous === undefined && !outside)) {
      return;
    }
    for (const id of this.used) {
      this.outdated.add(id);
    }
    this.enqueue(this.watched.keys(), held);
    this.enqueue(this.used, background);
    // Close the write gates before plugins hear which notes are gone.
    this.changed();
    for (const id of this.used) {
      this.updateDenied(id);
    }
  }

  // Plugins drop or restore what they show from this note.
  private updateDenied(id: string) {
    const denied = this.known(id).read === 'denied';
    if (denied === this.denied.has(id)) {
      return;
    }
    if (denied) {
      this.denied.add(id);
    } else {
      this.denied.delete(id);
    }
    if (this.binding.hasDocument(id)) {
      this.binding.invalidate(id, 'access');
    }
  }

  private changed() {
    this.sendRefused();
    if (this.binding.workspace !== this.workspace) {
      return;
    }
    // Tags, folders and what plugins share are in the workspace's own document.
    // The server treats it as a note with the ID of the workspace, so members
    // may change it. "Workspace_Properties_Update" is something else: the app
    // lets only admins define properties, and the server never asks for it.
    this.binding.canWriteWorkspace =
      !this.isOutside() &&
      this.guard.known('Doc_Update', this.workspace.id) === true;
    this.binding.canManageWorkspace = this.guard.known(manage) === true;
    this.binding.accessChanged.emit();
  }
}

export function bindPermissions({ binding }: Pick<Host, 'binding'>) {
  binding.bindSourcePermissions = source =>
    bindPermissions({ binding: source });
  let session:
    | {
        workspace: Workspace;
        tracker?: AccessTracker;
        loading?: Promise<AccessTracker>;
      }
    | undefined;

  const fixed = (workspace: Workspace) => {
    if (workspace.openOptions?.isSharedMode) {
      // Visitors have no role to ask about, only a page that was given to them.
      return { read: 'unknown', write: 'denied' } as const;
    }
    if (!workspace.flavour || workspace.flavour === 'local') {
      return { read: 'allowed', write: 'allowed' } as const;
    }
    return;
  };

  const track = (workspace: Workspace) => {
    if (binding.workspace !== workspace) {
      return Promise.reject(new Error('Workspace closed'));
    }
    if (session?.workspace !== workspace) {
      session?.tracker?.dispose();
      session = { workspace };
    }
    const owner = session;
    owner.loading ??= import('../../core/src/modules/permissions').then(
      ({ GuardService }) => {
        if (session !== owner) {
          throw new Error('Workspace closed');
        }
        owner.tracker = new AccessTracker(
          affineWorkspace(workspace).scope.get(GuardService),
          binding,
          workspace
        );
        return owner.tracker;
      }
    );
    // The next caller can load the module again.
    owner.loading.catch(() => {
      owner.loading = undefined;
    });
    return owner.loading;
  };
  const whenTracked = (use: (tracker: AccessTracker) => void) => {
    const { workspace } = binding;
    if (!workspace || fixed(workspace)) {
      return;
    }
    if (session?.workspace === workspace && session.tracker) {
      use(session.tracker);
    } else {
      track(workspace).then(use).catch(console.warn);
    }
  };

  binding.access = {
    known(workspace, id) {
      const tracker =
        session?.workspace === workspace ? session.tracker : undefined;
      return (
        fixed(workspace) ??
        tracker?.use(id) ?? { read: 'unknown', write: 'unknown' }
      );
    },
    copy(workspace, id) {
      return (
        fixed(workspace)?.write ??
        (session?.workspace === workspace
          ? session.tracker?.knownCopy(id)
          : undefined) ??
        'unknown'
      );
    },
    refresh: id => whenTracked(tracker => tracker.refresh(id)),
    watch(id) {
      let stopped = false;
      let stop: (() => void) | undefined;
      whenTracked(tracker => {
        if (!stopped) {
          stop = tracker.watch(id);
        }
      });
      return () => {
        stopped = true;
        stop?.();
      };
    },
  };
  binding.docReadPermission = async (workspace, id) => {
    const access = fixed(workspace);
    if (access) {
      return access.read === 'allowed';
    }
    const tracker = await track(workspace);
    return tracker.canRead(id);
  };
  binding.permission = async (workspace, action, id, mode) => {
    const access = fixed(workspace);
    if (access) {
      return access.write === 'allowed';
    }
    const tracker = await track(workspace);
    return tracker.may(action, id, mode);
  };
  binding.managePermission = async workspace => {
    const access = fixed(workspace);
    if (access) {
      return access.write === 'allowed';
    }
    const tracker = await track(workspace);
    return tracker.manages(true);
  };
  binding.docPermission = async (workspace, id) => {
    if (!fixed(workspace)) {
      await track(workspace)
        .then(tracker => tracker.settle(id))
        .catch(console.warn);
    }
    return () => binding.access?.known(workspace, id).write === 'allowed';
  };

  // The app asks about a note when it opens it, and not again. The guard passes
  // on what is heard here, so the editor on screen follows a change as well.
  let onScreen: { id: string; stop?: () => void } | undefined;
  binding.activeChanged.subscribe(current => {
    const id = current?.activeDocId;
    if (current && !id && onScreen) {
      // The app closes a note that may no longer be read. It opens again when
      // the user gets the right back.
      const known = binding.access?.known(binding.require(), onScreen.id);
      if (known?.read === 'denied') {
        return;
      }
    }
    if (id !== onScreen?.id) {
      onScreen?.stop?.();
      onScreen = id ? { id, stop: binding.access?.watch(id) } : undefined;
    }
  });

  binding.opened.subscribe(() => {
    const workspace = binding.require();
    if (!fixed(workspace)) {
      track(workspace).catch(console.warn);
    }
  });
  binding.closed.subscribe(() => {
    onScreen?.stop?.();
    onScreen = undefined;
    session?.tracker?.dispose();
    session = undefined;
  });
}
