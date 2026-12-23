import type { Subscription } from 'rxjs';

import type { GuardService } from '../../core/src/modules/permissions';
import { affineWorkspace } from './affine-workspace';
import type { Host } from './host';
import { patience } from './read-permission';
import type { Access, Workspace, WorkspaceBinding } from './workspace';

// Ask again when an older answer is used. The server announces new rights to
// one note only to those who listen and can read it, so for others this limits
// how long an old answer lasts.
const freshFor = 60_000;
const firstRetry = 1000;
const slowestRetry = 30_000;

const level = (allowed: boolean | undefined): Access =>
  allowed === undefined ? 'unknown' : allowed ? 'allowed' : 'denied';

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
  private readonly queue = new Set<string | undefined>();
  /** The notes that plugins have used or anyone has asked about. */
  private readonly used = new Set<string>();
  /** Answers from before the user got a different role. */
  private readonly outdated = new Set<string>();
  private readonly watched = new Map<string, number>();
  /** Notices from the server about watched notes. */
  private readonly notices = new Map<string, Subscription>();
  private readonly denied = new Set<string>();
  private readonly subscriptions: { unsubscribe(): void }[];
  private retryIn = firstRetry;
  private timer?: ReturnType<typeof setTimeout>;
  private recheckIn = firstRetry;
  private recheckTimer?: ReturnType<typeof setTimeout>;
  private recheckAgain = false;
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
    this.request(undefined);
  }

  known(id: string) {
    return {
      read: level(this.guard.known('Doc_Read', id)),
      write: this.outdated.has(id)
        ? 'unknown'
        : level(this.guard.known('Doc_Update', id)),
    };
  }

  /** What is known, for a caller who relies on it. */
  use(id: string) {
    const access = this.known(id);
    // Callers stop at a refusal, and nothing tells them that a grant ended.
    // The rights of an admin come from the role.
    if (access.read !== 'unknown' && !this.isAdmin()) {
      this.refresh(id);
    }
    return access;
  }

  /** Always asks, and rejects if there is no answer. */
  canRead(id: string) {
    return this.guard.confirm('Doc_Read', id);
  }

  /** Ask in the background, unless the answer is recent or on its way. */
  refresh(id: string | undefined) {
    if (this.disposed) {
      return;
    }
    if (id !== undefined) {
      this.used.add(id);
    }
    if (this.pending.has(id) || this.queue.has(id)) {
      return;
    }
    if (Date.now() - (this.checked.get(id) ?? 0) >= freshFor) {
      this.enqueue([id]);
    }
  }

  /** Keep the answer current even if nobody uses the note. */
  watch(id: string) {
    this.watched.set(id, (this.watched.get(id) ?? 0) + 1);
    this.refresh(id);
    this.listen(id);
    return () => {
      const count = this.watched.get(id) ?? 0;
      if (count > 1) {
        this.watched.set(id, count - 1);
      } else {
        this.watched.delete(id);
        this.notices.get(id)?.unsubscribe();
        this.notices.delete(id);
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
    for (const subscription of [
      ...this.subscriptions,
      ...this.notices.values(),
    ]) {
      subscription.unsubscribe();
    }
    this.notices.clear();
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
      this.guard.watchDoc(id).subscribe(() => this.enqueue([id]))
    );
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
    const request =
      id === undefined
        ? this.guard.can('Workspace_Properties_Update')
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
        if (round !== this.round) {
          // The role changed meanwhile, so this can be the previous answer.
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
        // Move it to the end, so one bad note cannot hold up the others.
        this.queue.delete(id);
        this.queue.add(id);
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

  private enqueue(ids: Iterable<string | undefined>) {
    for (const id of ids) {
      this.queue.add(id);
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
      while (!this.disposed && this.queue.size) {
        const [id] = this.queue;
        if (id !== undefined && !this.binding.hasDocument(id)) {
          this.queue.delete(id);
          this.outdated.delete(id);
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

  private readonly answered = (id: string | undefined) => {
    this.settled(id);
    if (id === undefined) {
      this.compareRights();
    } else {
      this.used.add(id);
      this.updateDenied(id);
      this.listen(id);
      if (
        this.known(id).read === 'allowed' &&
        this.guard.known('Workspace_Read') === false
      ) {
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
    for (const id of this.denied) {
      this.updateDenied(id);
    }
    clearTimeout(this.recheckTimer);
    this.recheckTimer = undefined;
    this.recheckIn = firstRetry;
    this.recheck();
    // Before the server answers, so that a demoted user cannot write.
    this.changed();
  };

  // Uploads by anyone in the workspace cause a stream of notices, so wait
  // longer and longer between two rounds until it ends.
  private recheck() {
    if (this.recheckTimer !== undefined) {
      this.recheckAgain = true;
      return;
    }
    // Other notes are checked on their next use, or if the role is new.
    const ids = [...this.watched.keys(), ...this.denied];
    // A question on its way can be from before the notice.
    this.recheckAgain = ids.some(id => this.pending.has(id));
    this.recheckTimer = setTimeout(() => {
      this.recheckTimer = undefined;
      if (this.recheckAgain) {
        this.recheckIn = Math.min(this.recheckIn * 2, slowestRetry);
        this.recheck();
      } else {
        this.recheckIn = firstRetry;
      }
    }, this.recheckIn);
    this.checked.clear();
    for (const id of ids) {
      this.queue.add(id);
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

  // Nothing says which role a user has below admin, or that it changed. What
  // the user may do in the workspace shows it. Rights to notes follow from it.
  private compareRights() {
    const previous = this.rights;
    this.rights = JSON.stringify([
      // Only a member has this one, and only an admin has the next.
      this.guard.known('Workspace_Read'),
      this.guard.known('Workspace_Settings_Update'),
      this.guard.known('Workspace_CreateDoc'),
      this.guard.known('Workspace_Properties_Update'),
    ]);
    if (this.isAdmin()) {
      // Every note is allowed now, without asking.
      this.outdated.clear();
      return;
    }
    // The first answer is no change, unless the user was just removed.
    if (
      previous === this.rights ||
      (previous === undefined && this.guard.known('Workspace_Read') !== false)
    ) {
      return;
    }
    for (const id of this.used) {
      this.outdated.add(id);
    }
    this.enqueue(this.used);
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
      this.binding.changes.emit({
        docId: id,
        added: [],
        changed: [],
        removed: [],
      });
    }
  }

  private changed() {
    if (this.binding.workspace !== this.workspace) {
      return;
    }
    this.binding.canWriteWorkspace =
      this.guard.known('Workspace_Properties_Update') === true;
    this.binding.accessChanged.emit();
  }
}

export function bindPermissions({ binding }: Pick<Host, 'binding'>) {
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
  const background = (use: (tracker: AccessTracker) => void) => {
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
    refresh: id => background(tracker => tracker.refresh(id)),
    watch(id) {
      let stopped = false;
      let stop: (() => void) | undefined;
      background(tracker => {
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
  binding.docPermission = async (workspace, id) => {
    if (!fixed(workspace)) {
      await track(workspace)
        .then(tracker => tracker.settle(id))
        .catch(console.warn);
    }
    return () => binding.access?.known(workspace, id).write === 'allowed';
  };

  binding.opened.subscribe(() => {
    const workspace = binding.require();
    if (!fixed(workspace)) {
      track(workspace).catch(console.warn);
    }
  });
  binding.closed.subscribe(() => {
    session?.tracker?.dispose();
    session = undefined;
  });
}
