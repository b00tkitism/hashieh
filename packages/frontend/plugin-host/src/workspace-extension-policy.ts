import {
  extensionDecision,
  type ExtensionPolicy,
  extensionPolicy,
  type ExtensionSnapshot,
} from '@affine/realtime/extension-policy';

import { PluginError } from './errors';
import { abortable } from './lifetime';
import type { Options } from './plugin';
import type { Workspace } from './workspace';
import {
  deniedPolicy,
  duringPolicy,
  type ExtensionPolicyClient,
  type InvalidPolicy,
  oldPolicy,
  policyError,
  policyHistory,
  policyResult,
  watchPolicy,
} from './workspace-extension-session';

type View =
  | 'local'
  | 'published'
  | 'checking'
  | 'legacy'
  | 'ready'
  | 'offline'
  | 'unavailable';
type Build = { id: string; version: string };
export type OpenPolicyClient = (
  workspace: Workspace
) => Promise<ExtensionPolicyClient>;
const connected = () => globalThis.navigator?.onLine !== false;
const transportError = (error: unknown) =>
  error instanceof Error &&
  (error.message.startsWith('Realtime offline') ||
    error.message.startsWith('Realtime request timed out') ||
    (error instanceof PluginError && error.code === 'timeout'));

/** A binding publishes a cloud workspace only after its current rules have
 * stopped restricted renderers. No changes to the user's install or grants. */
export class WorkspacePolicyGate {
  mode: View = 'local';
  workspace?: Workspace;
  snapshot?: ExtensionSnapshot;
  client?: ExtensionPolicyClient;
  private readonly history: ReturnType<typeof policyHistory>;
  private session = new AbortController();
  private view = new AbortController();
  private publish?: (allowed: boolean) => void;
  private pending?: Promise<void>;
  private retry?: ReturnType<typeof setTimeout>;
  private attempts = 0;

  constructor(
    storage: Options['storage'],
    private readonly open: OpenPolicyClient,
    private readonly changed: () => void
  ) {
    this.history = policyHistory(storage);
  }

  get signal() {
    return this.session.signal;
  }

  get allowsView() {
    return this.mode !== 'checking' && this.mode !== 'unavailable';
  }

  /** Match interrupted() exactly. A live allow rule cannot be reused when
   * the workspace requires a policy check on every restart. */
  get supportsOfflineStart() {
    if (!this.allowsView || !this.client?.same()) return false;
    const last = this.history.read(this.client);
    return last === 'open' || last === 'legacy';
  }

  decision(build: Build) {
    if (!this.allowsView) return 'restrict';
    const current = this.snapshot;
    return current
      ? extensionDecision(current.policy, build.id, build.version)
      : 'allow';
  }

  assert(build: Build, installation = false) {
    if (!this.allowsView) throw policyError();
    if (installation && this.mode === 'published') throw deniedPolicy();
    if (installation && this.mode === 'offline')
      throw new PluginError('offline', 'Reconnect before changing extensions');
    if (
      (this.client && !this.client.same()) ||
      this.decision(build) === 'restrict'
    )
      throw deniedPolicy();
  }

  async settled() {
    while (this.mode === 'checking' && this.pending) await this.pending;
  }

  show(workspace: Workspace | undefined, publish: (allowed: boolean) => void) {
    this.publish = publish;
    const published = workspace?.openOptions?.isSharedMode === true;
    if (
      this.workspace === workspace &&
      published === (this.mode === 'published')
    ) {
      publish(this.allowsView);
      return;
    }
    this.view.abort();
    this.view = new AbortController();
    this.workspace = workspace;
    this.attempts = 0;
    // The static public document store has no workspace membership. A reader
    // can use an approved renderer on those read-only bytes. Never negotiate
    // or cache member authorization from a published page, even when signed in.
    if (published || !workspace?.flavour || workspace.flavour === 'local') {
      this.cancel();
      this.mode = published ? 'published' : 'local';
      publish(true);
      this.changed();
      return;
    }
    const online = () => this.refresh();
    globalThis.addEventListener?.('online', online);
    this.view.signal.addEventListener(
      'abort',
      () => globalThis.removeEventListener?.('online', online),
      { once: true }
    );
    this.refresh();
  }

  private cancel() {
    clearTimeout(this.retry);
    this.session.abort();
    this.session = new AbortController();
    this.snapshot = undefined;
    this.client = undefined;
    this.pending = undefined;
  }

  refresh() {
    const workspace = this.workspace;
    if (
      !workspace?.flavour ||
      workspace.flavour === 'local' ||
      workspace.openOptions?.isSharedMode
    )
      return;
    this.cancel();
    this.mode = 'checking';
    const { signal } = this.session;
    this.pending = Promise.resolve().then(async () => {
      if (signal.aborted) return;
      await this.connect(workspace, signal);
    });
    this.publish?.(false);
    this.changed();
  }

  private async connect(workspace: Workspace, signal: AbortSignal) {
    let client: ExtensionPolicyClient | undefined;
    const lost = (why: InvalidPolicy) => {
      if (signal.aborted) return;
      if (why === 'policy' || why === 'access') {
        this.refresh();
        return;
      }
      this.interrupted(why === 'offline', client);
    };
    try {
      client = await this.open(workspace);
      signal.throwIfAborted();
      if (client.target.workspaceId !== workspace.id || !client.same())
        throw policyError();
      if (!connected()) {
        lost('offline');
        return;
      }
      const result = await watchPolicy(client, this.history, signal, lost);
      signal.throwIfAborted();
      if (!client.same()) throw policyError();
      this.attempts = 0;
      this.client = client;
      this.snapshot = result ?? undefined;
      this.mode = result ? 'ready' : 'legacy';
      // Refuse the package before opening the workspace to any existing
      // onDidOpen subscriptions, including dependents of that package.
      this.changed();
      if (!signal.aborted) this.publish?.(true);
    } catch (error) {
      if (signal.aborted) return;
      const offline = transportError(error) || !connected();
      if (!offline && client?.same()) this.history.invalidate(client);
      this.interrupted(offline, client);
    }
  }

  private interrupted(offline: boolean, client?: ExtensionPolicyClient) {
    const last = offline && client?.same() && this.history.read(client);
    this.cancel();
    const { signal } = this.session;
    this.mode =
      last === 'open' || last === 'legacy' ? 'offline' : 'unavailable';
    this.client = client;
    if (client && this.mode === 'offline') {
      duringPolicy(
        signal,
        client.watchAccount(() => {
          if (!signal.aborted) this.interrupted(false);
        })
      );
    }
    if (signal.aborted) return;
    this.publish?.(this.allowsView);
    this.changed();
    if (connected() && !signal.aborted) {
      const delay = Math.min(30000, 1000 * 2 ** Math.min(this.attempts++, 5));
      this.retry = setTimeout(() => {
        if (!signal.aborted) this.refresh();
      }, delay);
    }
  }

  /** A retained remote source needs its own live policy and account.
   * It never inherits a legacy or offline fallback from the active view. */
  async source(
    workspace: Workspace,
    build: Build,
    signal: AbortSignal,
    close: () => void,
    dependencies: readonly Build[] = []
  ) {
    this.assert(build, true);
    for (const dependency of dependencies) this.assert(dependency, true);
    if (workspace.openOptions?.isSharedMode) throw deniedPolicy();
    if (this.mode === 'legacy') throw policyError();
    if (workspace.flavour === 'local') return;
    const client = await abortable(signal, this.open(workspace));
    if (client.target.workspaceId !== workspace.id || !client.same())
      throw policyError();
    const current = await watchPolicy(client, this.history, signal, close);
    signal.throwIfAborted();
    if (!current) throw policyError();
    if (
      [build, ...dependencies].some(
        item =>
          extensionDecision(current.policy, item.id, item.version) ===
          'restrict'
      )
    )
      throw deniedPolicy();
  }

  async prepare(proposed: ExtensionPolicy, caller: AbortSignal) {
    const { client, snapshot, workspace, view } = this;
    const check = () => {
      if (
        this.mode !== 'ready' ||
        this.snapshot !== snapshot ||
        !client?.same() ||
        !snapshot?.canManage ||
        !workspace ||
        caller.aborted ||
        this.view !== view
      )
        throw oldPolicy();
    };
    check();
    if (!client || !snapshot || !workspace) throw policyError();
    const policy = extensionPolicy.parse(proposed);
    const input = { ...client.target, expected: snapshot.revision, policy };
    const signal = AbortSignal.any([caller, this.signal]);
    const preview = policyResult(client, await client.review(input, signal));
    check();
    if (
      preview.status !== 'review' ||
      !preview.canManage ||
      preview.revision !== input.expected ||
      JSON.stringify(preview.policy) !== JSON.stringify(snapshot.policy) ||
      JSON.stringify(preview.proposed) !== JSON.stringify(policy)
    )
      throw oldPolicy();
    const dispatch = () => this.history.invalidate(client);
    const recheck = () => {
      if (this.client === client && this.snapshot === snapshot) this.refresh();
    };
    let used = false;
    return {
      signal,
      before: preview.policy,
      after: preview.proposed,
      target: client.target,
      origin: client.origin,
      async apply() {
        check();
        if (used || signal.aborted || Date.now() >= preview.expiresAt)
          throw oldPolicy();
        used = true;
        // The accepted write can publish its own invalidation before the
        // reply arrives. Keep the workspace/account guard through that reply.
        const account = new AbortController();
        const off = client.watchAccount(() => account.abort());
        const during = AbortSignal.any([view.signal, account.signal, caller]);
        try {
          during.throwIfAborted();
          check();
          // A lost reply can represent a committed restriction. Do not reuse
          // this account's previously open decision during the outage.
          dispatch();
          const result = policyResult(
            client,
            await client.apply(
              {
                ...input,
                review: preview.review,
              },
              during
            )
          );
          during.throwIfAborted();
          if (
            result.status !== 'applied' ||
            !result.revision ||
            JSON.stringify(result.policy) !== JSON.stringify(policy)
          )
            throw oldPolicy();
          return result.revision;
        } finally {
          off();
          recheck();
        }
      },
    };
  }
}
