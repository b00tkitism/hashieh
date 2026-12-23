import { I18n } from '@affine/i18n';
import Ajv from 'ajv';

import { Actions } from './actions';
import { AIProposals } from './ai-proposals';
import { AITools } from './ai-tools';
import { catalogTransition, whileUsingFiles } from './catalog-lock';
import { createContext } from './context';
import { Decorations } from './decorations';
import { errorText, PluginError } from './errors';
import { ExtensionRegistry } from './extension-registry';
import { Grants } from './grants';
import type { Json } from './json';
import { bounded, Lifetime, Signal } from './lifetime';
import { dropLocal } from './local';
import {
  findConflict,
  type Manifest,
  manifest as manifestSchema,
  resolvePlugins,
} from './manifest';
import { PluginAuth } from './oauth';
import {
  type DownloadOptions,
  type Entry,
  type Handler,
  isEnabled,
  matchesActivation,
  type Options,
  type SlotRegistration,
  type Source,
} from './plugin';
import { PluginPreferences } from './preferences';
import type { IndexProvider } from './search';
import { PluginSecrets } from './secrets';
import type { CatalogServer } from './startup';
import { type StalledJobs, TaskQueue } from './tasks';
import { Timings } from './timings';
import { addStyle, notify } from './ui';
import { UnsavedWork } from './unsaved-work';
import { WorkspaceBinding } from './workspace';

export class Host {
  readonly actions = new Actions();
  readonly decorations = new Decorations();
  readonly entries = new Map<string, Entry>();
  readonly errors: string[] = [];
  readonly binding = new WorkspaceBinding();
  readonly updates = new Signal<void>();
  readonly editorUpdates = new Signal<void>();
  readonly replayBlocks = new Signal<void>();
  revision = 0;
  editorRevision = 0;
  mountedEditors = 0;
  needsReload = false;
  readonly providers = new Set<IndexProvider>();
  readonly providerUpdates = new Signal<void>();
  /** Notes whose plugin text the index has to ask for again, or all. */
  readonly staleText = new Signal<string[] | undefined>();
  readonly slots = new Map<string, SlotRegistration>();
  readonly extensions: ExtensionRegistry;
  readonly ai: AITools;
  readonly proposals?: AIProposals;
  readonly secrets: PluginSecrets;
  readonly auth: PluginAuth;
  readonly unsavedWork = new UnsavedWork();
  readonly grants: Grants;
  /**
   * The web session whose catalog, approvals and data this page uses. Native
   * clients leave it undefined: there, approvals belong to the device.
   */
  account?: string;
  /** Who is signed in to the current workspace's server, on every platform. */
  aiAccount?: string;
  private workspaceAccount?: string;
  /** Set while data from before accounts were separated awaits a decision. */
  reviewSharedData?: () => void;
  server?: CatalogServer;

  private readonly stalledJobs: StalledJobs = { total: 0 };
  private readonly commands = new Map<string, Entry>();
  private readonly handlers = new Map<string, Handler>();
  private readonly preferences: PluginPreferences;
  private transitions = Promise.resolve();
  private maintenance?: AbortController;
  /** Settles when this start has finished with the saved files. */
  maintained?: Promise<void>;
  private readonly changedRevisions = new Set<string>();
  private running = false;
  private readonly deferredEvents = new Set<string>();

  constructor(private readonly options: Options) {
    this.ai = new AITools(this, options);
    if (options.aiEdits && options.aiReview) {
      const proposals = new AIProposals(
        this,
        options.aiEdits,
        options.aiReview
      );
      this.proposals = proposals;
      this.ai.prepareProposal = (...args) => proposals.prepare(...args);
    }
    this.extensions = new ExtensionRegistry(
      options,
      (entry, reason) => this.fail(entry, reason),
      this.refresh
    );
    this.preferences = new PluginPreferences(
      options.storage,
      this.binding,
      this.update,
      options.dataStorage
    );
    this.grants = new Grants(
      options.storage,
      this.entries,
      () => {
        // Handles that may write now, or no longer, tell their plugins.
        this.binding.accessChanged.emit();
        this.update();
      },
      options.askPermission
    );
    this.preferences.mayShare = entry =>
      this.grants.has(entry, 'workspace.write');
    const account = () => this.dataAccount;
    this.secrets = new PluginSecrets(account);
    this.auth = new PluginAuth(account, this.secrets, options.auth);
    this.binding.opened.subscribe(() => {
      this.preferences.observeWorkspace();
      this.fire('onWorkspace').catch(console.error);
    });
    this.binding.activeChanged.subscribe(this.update);
    this.binding.selected.subscribe(() => {
      this.fire('onDoc').catch(console.error);
    });
  }

  update = () => {
    this.revision++;
    this.updates.emit();
  };

  /** Local storage for what this device knows about its plugins. */
  get storage() {
    return this.options.storage;
  }

  /** The account that owns settings, device storage and local collections. */
  get dataAccount() {
    return this.account ?? this.workspaceAccount ?? 'local';
  }

  /** Native clients only. Plugins hear which of their values are different. */
  setDataAccount(account: string) {
    if (this.workspaceAccount !== account) {
      const previous = this.dataAccount;
      this.preferences.switchAccount(this.entries.keys(), () => {
        this.workspaceAccount = account;
        this.options.dataStorage?.setAccount(account);
      });
      this.secrets.switched(previous);
    }
  }

  refresh = (failed = false) => {
    if (this.mountedEditors && !failed) {
      if (!this.needsReload) {
        notify(I18n['com.affine.plugins.reload-notice']());
      }
      this.needsReload = true;
      this.update();
      return;
    }
    this.editorRevision++;
    queueMicrotask(() => this.editorUpdates.emit());
  };

  private dispose(entry: Entry) {
    entry.generation++;
    entry.lifetime.dispose();
    entry.exports = undefined;
    entry.pending = undefined;
    entry.validate = undefined;
  }

  fail(
    entry: Entry,
    reason: unknown,
    // A slow or missing download says nothing about the plugin's code.
    countFailure = !entry.source.awaitingFiles?.()
  ) {
    if (entry.status === 'failed' || entry.lifetime.disposed) {
      return;
    }
    entry.status = 'failed';
    entry.reason = String(reason);
    if (countFailure) {
      this.preferences.record(entry, entry.failures + 1);
    }
    for (const dependency of this.entries.values()) {
      if (
        dependency.manifest.dependencies[entry.manifest.id] &&
        !dependency.lifetime.disposed &&
        dependency.status !== 'disabled'
      ) {
        this.fail(
          dependency,
          `Dependency failed: ${entry.manifest.id}`,
          countFailure
        );
      }
    }
    this.dispose(entry);
    notify(`${entry.manifest.name}: ${entry.reason}`);
    this.update();
  }

  async load(sources: Source[]) {
    const candidates = new Map<string, Manifest>();
    for (const source of sources) {
      try {
        const manifest = manifestSchema.parse(source.manifest);
        if (this.entries.has(manifest.id)) {
          throw new Error(`Duplicate plugin ${manifest.id}`);
        }
        const failures = this.preferences.failures(manifest.id);
        const timings = new Timings();
        const entry: Entry = {
          installation: this.options.storage.getItem(
            `installation:${manifest.id}`
          ),
          timings,
          tasks: new TaskQueue(timings, this.stalledJobs),
          manifest,
          source,
          lifetime: new Lifetime(timings, manifest.id),
          status: 'discovered',
          failures,
          generation: 0,
        };
        this.entries.set(manifest.id, entry);
        if (!source.enabled || !source.installed || failures >= 3) {
          entry.status = 'disabled';
          if (failures >= 3) {
            entry.reason = I18n['com.affine.plugins.failed-starts']();
          }
        } else {
          candidates.set(manifest.id, manifest);
        }
      } catch (err) {
        this.errors.push(String(err));
      }
    }
    await this.configureAll(candidates);
    this.update();
  }

  // A plugin that cannot load leaves its IDs free. Resolve the others again,
  // so that a plugin it kept out runs instead of neither.
  private async configureAll(candidates: Map<string, Manifest>) {
    const { platform, version } = this.options;
    const { order, failures } = resolvePlugins(candidates, platform, version);
    for (const [id, reason] of failures) {
      const entry = this.requireEntry(id);
      entry.status = 'disabled';
      entry.reason = reason;
    }
    for (const id of order) {
      const entry = this.requireEntry(id);
      if (entry.lifetime.disposed) {
        continue;
      }
      if (entry.status === 'disabled') {
        entry.status = 'discovered';
        entry.reason = undefined;
      }
      if (entry.status === 'discovered') {
        await this.configure(entry, 'startup');
      }
    }
    const loaded = order.filter(
      id => this.requireEntry(id).status !== 'failed'
    );
    if (failures.size && loaded.length < order.length) {
      // Those that run come first, which lets them keep what they claim.
      const remaining = new Map<string, Manifest>();
      for (const id of [...loaded, ...failures.keys()]) {
        remaining.set(id, this.requireEntry(id).manifest);
      }
      await this.configureAll(remaining);
    }
  }

  private requireEntry(id: string) {
    const entry = this.entries.get(id);
    if (!entry) {
      throw new Error(`Unknown plugin ${id}`);
    }
    return entry;
  }

  private async configure(entry: Entry, phase: 'startup' | 'enable') {
    const { manifest, lifetime, source } = entry;
    try {
      for (const id of Object.keys(manifest.dependencies)) {
        const dependency = this.entries.get(id);
        if (!dependency || !isEnabled(dependency.status)) {
          throw new Error(`Unavailable dependency: ${id}`);
        }
      }
      const { prepare } = source;
      if (prepare) {
        await entry.timings.measure('prepare', () =>
          bounded(() => prepare(lifetime.signal), this.options.timeout)
        );
        lifetime.assertActive();
      }
      if (manifest.contributes.settings) {
        if (!source.schema) {
          throw new Error('Missing settings schema');
        }
        if (source.schema.type !== 'object') {
          throw new Error('Settings schema must describe an object');
        }
        entry.validate = new Ajv({
          strict: false,
          allErrors: true,
          useDefaults: true,
        }).compile(source.schema);
      }
      const plugin = await entry.timings.measure('load', () =>
        bounded(() => source.load(lifetime.signal), this.options.timeout)
      );
      if (lifetime.disposed || entry.lifetime !== lifetime) {
        return;
      }
      entry.plugin = plugin;
      entry.status = 'loaded';
      const { blockFlavours, inlineAttributes } = manifest.contributes;
      if (
        (blockFlavours.length || inlineAttributes.length) &&
        !plugin.configure
      ) {
        throw new Error('Block schemas require configure');
      }
      // The framework is built after load(), even when session checks delay
      // start(). Enabling a plugin cannot reopen the registration window.
      if (plugin.configure && (phase === 'enable' || this.running)) {
        entry.status = 'pending reload';
        this.update();
        return;
      }
      if (plugin.configure) {
        await entry.timings.measure('configure', () =>
          bounded(() => this.extensions.configure(entry), this.options.timeout)
        );
      }

      this.registerCommands(entry);
      if (source.css !== undefined) {
        addStyle(lifetime, source.css);
      }
      entry.status = 'configured';
    } catch (error) {
      if (entry.lifetime === lifetime) {
        // Someone else owns the ID, which says nothing about this plugin's code.
        const conflict =
          error instanceof PluginError && error.code === 'conflict';
        this.fail(entry, error, conflict ? false : undefined);
      }
    }
  }

  private registerCommands(entry: Entry) {
    const { manifest, lifetime } = entry;
    for (const command of manifest.contributes.commands) {
      const owner = this.commands.get(command.id);
      if (owner) {
        // resolvePlugins() reports this before the plugin loads.
        throw new PluginError(
          'conflict',
          `Command ${command.id} belongs to ${owner.manifest.id}`
        );
      }
      this.commands.set(command.id, entry);
      this.actions.register(command, lifetime);
      lifetime.add(() => this.commands.delete(command.id), 'host:command');
      const off = this.options.palette?.(command, async (...args) => {
        try {
          await this.execute(command.id, ...args);
        } catch (error) {
          notify(`${manifest.name}: ${errorText(error)}`);
        }
      });
      if (off) {
        lifetime.add(off, 'host:command');
      }
    }
  }

  async start() {
    this.running = true;
    for (const event of this.deferredEvents) {
      await this.fire(event);
    }
    this.deferredEvents.clear();
    await this.fire('onStartup');
    if (this.binding.current) {
      await this.fire('onWorkspace');
    }
    if (this.binding.activeDocId) {
      await this.fire('onDoc');
    }
    this.maintained ??= this.maintainFiles();
  }

  // After the first start, free old revisions and fetch files that earlier
  // starts could not save. A change by the user stops this until the next one.
  private async maintainFiles() {
    const { signal } = (this.maintenance = new AbortController());
    await this.server?.pruneFiles().catch(console.warn);
    for (const { source } of this.entries.values()) {
      if (!source.enabled || !source.checkOffline) {
        continue;
      }
      if (signal.aborted) {
        return;
      }
      const ready = await source.checkOffline(signal).catch(error => {
        console.warn(error);
        return false;
      });
      if (!signal.aborted && source.offlineReady !== ready) {
        source.offlineReady = ready;
        this.update();
      }
    }
  }

  async fire(event: string) {
    if (!this.running) {
      if (event.startsWith('onBlock:') || event.startsWith('onSlot:')) {
        this.deferredEvents.add(event);
      }
      return;
    }
    await Promise.allSettled(
      [...this.entries.values()]
        .filter(
          entry =>
            entry.status === 'configured' &&
            matchesActivation(entry.manifest, event)
        )
        .map(entry => this.activate(entry.manifest.id))
    );
  }

  async activate(id: string): Promise<unknown> {
    // Commands are registered during load, before startup has verified the
    // session. Reject early calls without marking the plugin as failed.
    if (!this.running) {
      throw new PluginError('unavailable', 'Plugin host has not started');
    }
    const entry = this.entries.get(id);
    if (!entry || !isEnabled(entry.status)) {
      throw new PluginError('unavailable', `${id} unavailable`);
    }
    if (entry.pending) {
      return entry.pending;
    }
    const generation = entry.generation;
    entry.pending = Promise.resolve()
      .then(async () => {
        for (const dependency of Object.keys(entry.manifest.dependencies)) {
          await this.activate(dependency);
        }
        if (generation !== entry.generation) {
          throw new PluginError('unavailable', 'Activation canceled');
        }
        const result = await entry.timings.measure('activate', () =>
          bounded(
            () => entry.plugin?.activate?.(this.context(entry)),
            this.options.timeout
          )
        );
        if (generation !== entry.generation) {
          throw new PluginError('unavailable', 'Activation canceled');
        }
        entry.exports = result;
        entry.status = 'active';
        entry.failures = 0;
        this.preferences.record(entry, 0);
        this.update();
        return result;
      })
      .catch(err => {
        if (generation === entry.generation) {
          this.fail(entry, err);
        }
        throw err;
      });
    return entry.pending;
  }

  context(entry: Entry) {
    entry.lifetime.assertActive();
    return createContext(this, entry, this.options, this.preferences);
  }

  registerHandler(entry: Entry, id: string, handler: Handler) {
    if (this.commands.get(id) !== entry || this.handlers.has(id)) {
      throw new PluginError('invalid', `Duplicate or undeclared command ${id}`);
    }
    this.handlers.set(id, handler);
    return entry.lifetime.add(() => this.handlers.delete(id), 'command');
  }

  /** Start the plugin that owns a command, which can take a while. */
  async prepare(id: string) {
    const owner = this.commands.get(id);
    if (owner) {
      await this.activate(owner.manifest.id);
    }
  }

  execute = async (id: string, ...args: unknown[]) => {
    const owner = this.commands.get(id);
    if (!owner) {
      if (this.options.execute) {
        return this.options.execute(id);
      }
      throw new PluginError('not_found', `Unknown command: ${id}`);
    }
    // Direct plugin execution bypasses the app's command registry. Activation
    // is shared with the registry notification when invoked via the palette.
    void this.fire('onCommand:' + id).catch(console.error);
    await this.activate(owner.manifest.id);
    const handler = this.handlers.get(id);
    if (!handler) {
      throw new PluginError('unavailable', `No handler for ${id}`);
    }
    return owner.timings.measure(`command:${id.slice(0, 150)}`, () =>
      handler(...args)
    );
  };

  /**
   * Installing downloads and checks every file before other windows are locked
   * out. Cancelling `options.signal` rejects and leaves the approval unchanged.
   */
  enable(id: string, enabled: boolean, options?: DownloadOptions) {
    if (!enabled) {
      return this.transition(id, 'disable');
    }
    return this.enqueue(async () => {
      const entry = this.requireEntry(id);
      const saved = this.options.storage.getItem(`enabled:${id}`);
      const approve = () =>
        catalogTransition(async () => {
          options?.signal?.throwIfAborted();
          await this.toggle(id, 'enable', saved);
        });
      if (!entry.source.verifyFiles) {
        return approve();
      }
      await whileUsingFiles(async () => {
        if (await this.download(entry, options)) {
          await approve();
        }
      });
    });
  }

  private async download(entry: Entry, options?: DownloadOptions) {
    const { manifest, source, status } = entry;
    options?.signal?.throwIfAborted();
    if (
      !source.verifyFiles ||
      (status !== 'disabled' && status !== 'failed') ||
      this.enableIssues().has(manifest.id)
    ) {
      // Nothing to fetch. toggle() reports why it cannot be enabled.
      return true;
    }
    this.checkRelated(manifest);
    await this.server?.checkInstall();
    try {
      const { offlineReady } = await source.verifyFiles(options);
      source.offlineReady = offlineReady;
      return true;
    } catch (error) {
      options?.signal?.throwIfAborted();
      // A corrupt download is retryable. Never mark the code approved or
      // count it against the plugin's failed activation limit.
      entry.reason = String(error);
      this.update();
      return false;
    }
  }

  removeCatalogPlugin(id: string) {
    return this.transition(id, 'remove');
  }

  private transition(id: string, action: 'disable' | 'remove') {
    return this.enqueue(() => catalogTransition(() => this.toggle(id, action)));
  }

  private enqueue(run: () => Promise<void>) {
    // A change by the user takes priority over background downloads.
    this.maintenance?.abort();
    // Keep concurrent toggles in order
    // so two enables cannot import twice or orphan an active lifetime.
    const next = this.transitions.then(run);
    // The caller receives the rejection. A failed operation must not block
    // every subsequent toggle in the queue.
    this.transitions = next.catch(() => undefined);
    return next;
  }

  private async toggle(
    id: string,
    action: 'enable' | 'disable' | 'remove',
    saved?: string | null
  ) {
    const entry = this.requireEntry(id);
    this.checkRelated(entry.manifest);
    if (this.changedRevisions.has(id)) {
      throw new Error('Plugin changed. Reload to retry.');
    }
    if (action !== 'enable' && !entry.source.installed) {
      throw new Error('Plugin is not installed');
    }
    try {
      if (action !== 'enable') {
        await this.server?.checkInstall();
        this.checkRelated(entry.manifest);
        for (const dependent of this.dependents(id)) {
          await this.disable(dependent);
        }
        await this.disable(entry);
        if (action === 'remove') {
          await dropLocal(
            this.dataAccount,
            id,
            async () => {
              await this.server?.checkInstall();
              this.checkDecision(entry);
              const installation = crypto.randomUUID();
              this.options.storage.setItem(`installation:${id}`, installation);
              entry.installation = installation;
            },
            this.account === undefined
          );
          this.checkDecision(entry);
          await this.secrets.clear(id, this.account);
          this.clearDeviceData(id);
          this.grants.clear(id);
          this.options.storage.removeItem(`pin:${id}`);
          this.options.storage.removeItem(`rollback:${id}`);
          this.options.storage.setItem(
            `enabled:${id}`,
            `removed:${entry.source.base}`
          );
          entry.source.removed = true;
          entry.source.savedApproval = `removed:${entry.source.base}`;
          entry.source.installed = false;
          entry.source.offlineReady = undefined;
          await this.server?.removeFiles(entry.source.base).catch(console.warn);
        }
      } else if (entry.status === 'disabled' || entry.status === 'failed') {
        await this.enableEntry(entry, saved);
      }
    } finally {
      // Dependents may already have changed state before a later save failed.
      this.update();
    }
  }

  private checkDecision({ source, manifest, installation }: Entry) {
    this.server?.checkServer();
    if (
      installation !==
      this.options.storage.getItem(`installation:${manifest.id}`)
    ) {
      throw new Error('Plugin installation changed. Reload to retry.');
    }
    if (
      source.savedApproval !== undefined &&
      this.options.storage.getItem(`enabled:${manifest.id}`) !==
        source.savedApproval
    ) {
      throw new Error('Plugin approval changed. Reload to retry.');
    }
  }

  private checkRelated(manifest: Manifest) {
    // Include disabled entries: another tab may have enabled one since this
    // settings list was rendered. Optional dependencies never block a change.
    const checked = new Set<string>();
    const visit = (id: string) => {
      const entry = this.entries.get(id);
      if (!entry || checked.has(id)) {
        return;
      }
      checked.add(id);
      this.checkDecision(entry);
      const current = id === manifest.id ? manifest : entry.manifest;
      for (const dependency of Object.keys(current.dependencies)) {
        visit(dependency);
      }
    };
    visit(manifest.id);
    for (const entry of this.dependents(manifest.id, true)) {
      visit(entry.manifest.id);
    }
  }

  // Use the same order for confirmation and teardown. Dependents may need
  // their dependencies' exports during cleanup.
  dependents(id: string, includeDisabled = false) {
    const visited = new Set([id]);
    const result: Entry[] = [];
    const visit = (dependency: string) => {
      for (const entry of this.entries.values()) {
        const { manifest, status } = entry;
        if (
          (includeDisabled || isEnabled(status)) &&
          manifest.dependencies[dependency] &&
          !visited.has(manifest.id)
        ) {
          visited.add(manifest.id);
          visit(manifest.id);
          result.push(entry);
        }
      }
    };
    visit(id);
    return result;
  }

  private async disable(entry: Entry) {
    this.checkDecision(entry);
    const { id } = entry.manifest;
    await this.options.setEnabled?.(id, false, entry.source);
    if (entry.source.savedApproval !== undefined) {
      entry.source.savedApproval = `disabled:${entry.source.approval}`;
    }
    entry.source.enabled = false;
    entry.reason = undefined;
    this.dispose(entry);
    entry.status = entry.plugin?.configure ? 'pending reload' : 'disabled';
  }

  // Resolve the shared catalog once for the whole settings list. A plugin
  // can be compatible but still need a separately approved dependency.
  enableIssues(replacement?: Manifest) {
    const candidates = new Map<string, Manifest>();
    for (const [key, entry] of this.entries) {
      candidates.set(
        key,
        replacement?.id === key ? replacement : entry.manifest
      );
    }
    const { platform, version } = this.options;
    const running = [...this.entries.values()]
      .filter(({ status }) => isEnabled(status))
      .map(({ manifest }) => manifest);
    // One that failed or waits for a reload still gets its IDs at the next
    // start, so it counts until the user disables it. If a running plugin has
    // them now, only that one counts.
    const claimed = [...candidates.values()].filter(({ id }) => {
      const { manifest, source, status } = this.requireEntry(id);
      return (
        isEnabled(status) ||
        (source.enabled &&
          status !== 'disabled' &&
          !findConflict(manifest, running))
      );
    });
    const { order, failures } = resolvePlugins(
      candidates,
      platform,
      version,
      claimed
    );
    for (const id of order) {
      const { dependencies } =
        replacement?.id === id ? replacement : this.requireEntry(id).manifest;
      for (const dep of Object.keys(dependencies)) {
        const dependency = this.requireEntry(dep);
        if (!isEnabled(dependency.status)) {
          failures.set(id, `Enable ${dependency.manifest.name} (${dep}) first`);
          break;
        }
      }
    }
    return failures;
  }

  async changeRevision(id: string, options?: DownloadOptions) {
    const target = this.requireEntry(id);
    const { source, generation } = target;
    const next = source.alternate;
    const check = () => {
      if (
        !next ||
        next !== source.alternate ||
        !source.installed ||
        generation !== target.generation
      ) {
        throw new Error('Plugin changed. Reload to retry.');
      }
      this.checkRelated(next.manifest);
      const issues = this.enableIssues(next.manifest);
      for (const entry of [target, ...this.dependents(id)]) {
        const reason = issues.get(entry.manifest.id);
        if (reason) {
          throw new Error(`${entry.manifest.name}: ${reason}`);
        }
      }
      return next;
    };
    return this.enqueue(async () => {
      await check().apply(check, options);
      source.alternate = undefined;
      this.changedRevisions.add(id);
    });
  }

  private async enableEntry(entry: Entry, saved?: string | null) {
    const { id } = entry.manifest;
    // A queued transition can change eligibility after confirmation.
    const reason = this.enableIssues().get(id);
    if (reason) {
      throw new Error(reason);
    }

    const key = `enabled:${id}`;
    await this.server?.checkInstall();
    this.checkRelated(entry.manifest);
    if (saved !== this.options.storage.getItem(key)) {
      throw new Error('Plugin approval changed. Reload to retry.');
    }
    if (entry.source.previousApproval) {
      const approval = saved?.replace(/^disabled:/, '');
      if (
        approval !== entry.source.previousApproval &&
        approval !== entry.source.approval
      ) {
        throw new Error('Plugin approval changed. Reload to retry.');
      }
      this.options.storage.removeItem(`pin:${id}`);
    }
    await this.options.setEnabled?.(id, true, entry.source);
    if (entry.source.savedApproval !== undefined) {
      entry.source.savedApproval = entry.source.approval;
    }
    entry.source.installed = true;
    entry.source.enabled = true;
    entry.source.removed = false;
    this.preferences.record(entry, 0);
    entry.failures = 0;
    entry.reason = undefined;
    entry.lifetime = new Lifetime(entry.timings, id);
    entry.status = 'discovered';
    await this.configure(entry, 'enable');
    if (this.running) {
      await this.start();
      if (entry.manifest.activation.some(key => key.startsWith('onBlock:'))) {
        this.replayBlocks.emit();
      }
    }
  }

  settings(id: string, workspace = false) {
    return this.preferences.settings(this.requireEntry(id), workspace);
  }

  save(id: string, values: Record<string, Json>, workspace = false) {
    const entry = this.requireEntry(id);
    this.checkDecision(entry);
    this.preferences.save(entry, values, workspace);
  }

  clearDeviceData(id: string) {
    this.checkDecision(this.requireEntry(id));
    this.preferences.clearDeviceData(id);
  }
}
