import { I18n } from '@affine/i18n';
import Ajv from 'ajv';

import { Actions } from './actions';
import { AIProposals } from './ai-proposals';
import { AITools } from './ai-tools';
import { BootGuard, maxCrashes } from './boot-guard';
import { catalogTransition, whileUsingFiles } from './catalog-lock';
import { createContext } from './context';
import { Decorations } from './decorations';
import { DocMenus } from './doc-menus';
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
  isStopped,
  matchesActivation,
  type Options,
  type SlotRegistration,
  type Source,
} from './plugin';
import { ErrorLog, isTransient } from './plugin-errors';
import { PluginPreferences } from './preferences';
import type { IndexProvider } from './search';
import { PluginSecrets } from './secrets';
import type { CatalogServer } from './startup';
import { type StalledJobs, TaskQueue } from './tasks';
import { Timings } from './timings';
import type { Notice, NotifyOptions } from './toasts';
import { addStyle, notify } from './ui';
import { UnsavedWork } from './unsaved-work';
import { ViewRegistry } from './view-registry';
import { WorkspaceBinding } from './workspace';

const maxStrikes = 3;

/** Phases that every start repeats. An error in another one is no strike. */
const startPhases = new Set(['load', 'configure', 'setup', 'activate']);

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
  /** The user changed an approval in this window. */
  readonly decided = new Signal<void>();
  readonly guard: BootGuard;
  readonly slots = new Map<string, SlotRegistration>();
  readonly extensions: ExtensionRegistry;
  readonly ai: AITools;
  readonly proposals?: AIProposals;
  readonly secrets: PluginSecrets;
  readonly auth: PluginAuth;
  readonly views = new ViewRegistry(this);
  readonly docMenus = new DocMenus(this);
  readonly grants: Grants;
  readonly unsavedWork: UnsavedWork;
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
  /** Approved plugins that were kept out, and the reason they show for it. */
  private readonly keptOut = new Map<Entry, string>();
  private readonly commands = new Map<string, Entry>();
  private readonly handlers = new Map<string, Handler>();
  private readonly preferences: PluginPreferences;
  private transitions = Promise.resolve();
  private maintenance?: AbortController;
  /** Settles when this start has finished with the saved files. */
  maintained?: Promise<void>;
  /**
   * Revisions that this window approved for its next start, with the last
   * decision about them. `savedApproval` still belongs to the one that runs,
   * which must not convert data that is meant for the other.
   */
  private readonly changedRevisions = new Map<
    string,
    { approval: string; decision?: string | null }
  >();
  private running = false;
  private readonly deferredEvents = new Set<string>();
  /** Suspects of the last unfinished start, one after the other. */
  private turns = Promise.resolve();
  /** Plugins that another window stopped here, and the message about them. */
  private readonly stoppedElsewhere = new Set<string>();
  private stopNotice?: Notice;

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
    this.guard = new BootGuard(options.storage, options.platform, options.page);
    this.unsavedWork = new UnsavedWork(this.guard);
    this.extensions = new ExtensionRegistry(
      options,
      (entry, reason) => this.fail(entry, reason, 'setup'),
      this.refresh,
      ({ manifest, source }, phase, run) =>
        this.guard.runOnce(manifest.id, source.approval, phase, run)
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
    this.observeWhileEnabled();
    this.updates.emit();
  };

  /** The page shows a published note to a reader, signed in or not. */
  get isShared() {
    return !!this.binding.workspace?.openOptions?.isSharedMode;
  }

  private observeWhileEnabled() {
    if (this.entries.size) {
      this.binding.setObserving(
        [...this.entries.values()].some(({ status }) => isEnabled(status))
      );
    }
  }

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

  /**
   * Stop a plugin after an error. A strike counts towards switching it off, so
   * only its own code can earn one, and only in a phase that a start repeats.
   */
  fail(
    entry: Entry,
    error: unknown,
    phase = 'setup',
    strike = startPhases.has(phase) &&
      // A slow or missing download says nothing about the plugin's code.
      !entry.source.awaitingFiles?.() &&
      // Nor does a published page, where nothing can be written.
      !this.isShared &&
      !isTransient(error)
  ) {
    if (entry.status === 'failed' || entry.lifetime.disposed) {
      return;
    }
    entry.problems.report(phase, error);
    entry.status = 'failed';
    entry.reason = errorText(error);
    if (strike) {
      this.preferences.record(entry, entry.failures + 1);
    }
    for (const dependent of this.dependents(entry.manifest.id, true)) {
      if (!dependent.lifetime.disposed && dependent.status !== 'disabled') {
        this.block(dependent, entry);
      }
    }
    this.dispose(entry);
    notify(`${entry.manifest.name}: ${entry.reason}`);
    this.update();
  }

  /** It works, but it cannot run without a plugin that does not. */
  private block(entry: Entry, provider: Entry) {
    entry.status = 'blocked';
    this.showProvider(entry, provider);
    this.dispose(entry);
  }

  private showProvider(entry: Entry, { manifest }: Entry) {
    entry.reason = I18n['com.affine.plugins.blocked']({
      name: `${manifest.name} (${manifest.id})`,
    });
  }

  /** The plugin that has to run again before a blocked one can. */
  private awaitedProvider({ manifest }: Entry, seen = new Set<string>()) {
    let found: Entry | undefined;
    for (const id of Object.keys(manifest.dependencies)) {
      const provider = this.entries.get(id);
      if (!provider || this.isOn(provider) || seen.has(id)) {
        continue;
      }
      seen.add(id);
      const { status, source } = provider;
      // It is approved, but a conflict or something similar keeps it off.
      const isKeptOut =
        status === 'disabled' &&
        source.enabled &&
        !this.isSwitchedOff(provider);
      if (status !== 'blocked' && !isKeptOut) {
        return provider;
      }
      found ??= this.awaitedProvider(provider, seen);
    }
    return found;
  }

  /** It has nothing to wait for, but it cannot run for another reason. */
  private keepOut(entry: Entry, reason: string) {
    entry.status = 'disabled';
    entry.reason = reason;
    this.keptOut.set(entry, reason);
  }

  /** The approved plugin whose failure keeps this one from running. */
  private failedProvider({ manifest }: Entry, seen = new Set<string>()) {
    let found: Entry | undefined;
    for (const id of Object.keys(manifest.dependencies)) {
      const provider = this.entries.get(id);
      if (!provider || !provider.source.enabled || seen.has(id)) {
        continue;
      }
      seen.add(id);
      if (provider.status === 'failed' || this.isSwitchedOff(provider)) {
        return provider;
      }
      found ??= this.failedProvider(provider, seen);
    }
    return found;
  }

  /** The host keeps it off after failed or unfinished starts. */
  private isSwitchedOff({ failures, crashes }: Entry) {
    return failures >= maxStrikes || crashes >= maxCrashes;
  }

  async load(sources: Source[]) {
    const candidates = new Map<string, Manifest>();
    // Other windows must not take the starts in this one for broken ones.
    const release = await this.guard.stay();
    await this.guard.open();
    for (const source of sources) {
      try {
        const manifest = manifestSchema.parse(source.manifest);
        if (this.entries.has(manifest.id)) {
          throw new Error(`Duplicate plugin ${manifest.id}`);
        }
        const failures = this.preferences.failures(manifest.id);
        const crashes = this.guard.crashes(manifest.id, source.approval);
        const timings = new Timings();
        const problems = new ErrorLog(manifest.id, manifest.version);
        const entry: Entry = {
          installation: this.options.storage.getItem(
            `installation:${manifest.id}`
          ),
          timings,
          tasks: new TaskQueue(timings, this.stalledJobs),
          manifest,
          source,
          problems,
          lifetime: new Lifetime(timings, manifest.id, problems),
          status: 'discovered',
          failures,
          crashes,
          generation: 0,
        };
        this.entries.set(manifest.id, entry);
        const approved = source.enabled && source.installed;
        if (this.isSwitchedOff(entry)) {
          entry.reason =
            crashes >= maxCrashes
              ? I18n['com.affine.plugins.crashed-starts']()
              : I18n['com.affine.plugins.failed-starts']();
          if (approved && crashes >= maxCrashes) {
            notify(`${manifest.name}: ${entry.reason}`, { kind: 'warning' });
          }
        }
        if (!approved || this.isSwitchedOff(entry)) {
          entry.status = 'disabled';
        } else {
          candidates.set(manifest.id, manifest);
        }
      } catch (err) {
        this.errors.push(errorText(err));
      }
    }
    // The approvals were read before the other plugins were looked up.
    this.reconcile();
    try {
      if (!this.options.managementOnly) {
        await this.configureAll(candidates);
      }
    } finally {
      release();
    }
    this.update();
  }

  // A plugin that cannot load leaves its IDs free. Resolve the others again,
  // so that a plugin it kept out runs instead of neither.
  private async configureAll(candidates: Map<string, Manifest>) {
    const { platform, version } = this.options;
    const { order, failures } = resolvePlugins(candidates, platform, version);
    for (const [id, reason] of failures) {
      const entry = this.requireEntry(id);
      const provider = this.failedProvider(entry);
      if (provider) {
        this.block(entry, provider);
      } else {
        this.keepOut(entry, reason);
      }
    }
    const pauses = this.guard.plan(
      order.filter(id =>
        ['disabled', 'discovered'].includes(this.requireEntry(id).status)
      )
    );
    // The app is not there yet, so say why this start takes so long.
    const notice =
      pauses > 1000
        ? notify(
            I18n['com.affine.plugins.checking-starts']({
              seconds: String(Math.ceil(pauses / 1000)),
            }),
            { durationMs: null }
          )
        : undefined;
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
    await this.guard.finish();
    notice?.dispose();
    const loaded = order.filter(id => !this.requireEntry(id).lifetime.disposed);
    if (failures.size && loaded.length < order.length) {
      // Those that run come first, which lets them keep what they claim.
      const remaining = new Map<string, Manifest>();
      for (const id of [...loaded, ...failures.keys()]) {
        remaining.set(id, this.requireEntry(id).manifest);
      }
      await this.configureAll(remaining);
    }
  }

  // Another plugin changed, which can settle the reason or replace it.
  private updateReasons() {
    for (const entry of this.entries.values()) {
      const provider =
        entry.status === 'blocked' && this.awaitedProvider(entry);
      if (provider) {
        this.showProvider(entry, provider);
      }
    }
    for (const [entry, reason] of this.keptOut) {
      if (entry.reason !== reason) {
        // It has started since then, or shows something newer.
        this.keptOut.delete(entry);
      }
    }
    if (!this.keptOut.size) {
      return;
    }
    const issues = this.enableIssues();
    for (const entry of this.keptOut.keys()) {
      entry.reason = issues.get(entry.manifest.id);
      if (entry.reason === undefined) {
        this.keptOut.delete(entry);
      } else {
        this.keptOut.set(entry, entry.reason);
      }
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
    const { id } = manifest;
    let step = 'load';
    try {
      for (const required of Object.keys(manifest.dependencies)) {
        const dependency = this.requireEntry(required);
        if (!isEnabled(dependency.status)) {
          this.block(entry, dependency);
          return;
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
      if (phase === 'startup') {
        await this.guard.separate(id);
        lifetime.assertActive();
      }
      const plugin = await this.guard.run(id, source.approval, step, () =>
        entry.timings.measure('load', () =>
          bounded(() => source.load(lifetime.signal), this.options.timeout)
        )
      );
      if (lifetime.disposed || entry.lifetime !== lifetime) {
        return;
      }
      entry.plugin = plugin;
      entry.status = 'loaded';
      step = 'configure';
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
        await this.guard.run(id, source.approval, step, () =>
          entry.timings.measure('configure', () =>
            bounded(
              () => this.extensions.configure(entry),
              this.options.timeout
            )
          )
        );
        if (lifetime.disposed) {
          return;
        }
      }

      this.registerCommands(entry);
      if (source.css !== undefined) {
        addStyle(lifetime, source.css);
      }
      entry.status = 'configured';
      this.observeWhileEnabled();
    } catch (error) {
      if (entry.lifetime === lifetime) {
        // Someone else owns the ID, which says nothing about this plugin's code.
        const conflict =
          error instanceof PluginError && error.code === 'conflict';
        this.fail(entry, error, step, conflict ? false : undefined);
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
    if (this.options.managementOnly) {
      return;
    }
    this.reconcile();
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
      if (/^on(?:Block|Slot|View):/.test(event)) {
        this.deferredEvents.add(event);
      }
      return;
    }
    const ids = [...this.entries.values()]
      .filter(
        entry =>
          entry.status === 'configured' &&
          matchesActivation(entry.manifest, event)
      )
      .map(entry => entry.manifest.id);
    // The last start ended while these ran. One at a time shows which it was.
    // That takes a while, so nothing waits for them, and commands start theirs
    // at once.
    const suspects = new Set<string>();
    const others: string[] = [];
    for (const id of ids) {
      const needed = this.withDependencies(id);
      if (needed.some(key => this.guard.isSuspect(key))) {
        needed.forEach(key => suspects.add(key));
      } else {
        others.push(id);
      }
    }
    // activate() has reported each error by the time these settle.
    const started = Promise.allSettled(others.map(id => this.activate(id)));
    for (const id of suspects) {
      this.turns = this.turns.then(() => this.takeTurn(id));
    }
    await started;
  }

  private async takeTurn(id: string) {
    const entry = this.requireEntry(id);
    if (entry.status === 'configured') {
      await this.guard.quiet(id);
      await this.activate(id).catch(() => {});
    }
  }

  /** Everything that starts with this plugin, in that order. */
  private withDependencies(id: string, found = new Set<string>()) {
    for (const key of Object.keys(
      this.requireEntry(id).manifest.dependencies
    )) {
      if (!found.has(key)) {
        this.withDependencies(key, found);
      }
    }
    return [...found.add(id)];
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
        const result = await this.guard.run(
          id,
          entry.source.approval,
          'activate',
          () =>
            entry.timings.measure('activate', () =>
              bounded(
                () => entry.plugin?.activate?.(this.context(entry)),
                this.options.timeout
              )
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
          this.fail(entry, err, 'activate');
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
    const run = owner.lifetime.timed(`command:${id.slice(0, 150)}`, async () =>
      handler(...args)
    );
    return run();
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
      if (this.options.managementOnly && !entry.source.installed) {
        throw new PluginError('unavailable', 'Plugins are off');
      }
      const approve = () =>
        catalogTransition(async () => {
          options?.signal?.throwIfAborted();
          await this.toggle(id, 'enable', saved);
        });
      if (!entry.source.verifyFiles || this.options.managementOnly) {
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
      !isStopped(status) ||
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
      entry.reason = errorText(error);
      this.update();
      return false;
    }
  }

  removeCatalogPlugin(id: string) {
    return this.transition(id, 'remove');
  }

  private transition(id: string, action: 'disable' | 'remove') {
    const wasChanged = this.changedRevisions.has(id);
    return this.enqueue(() =>
      catalogTransition(async () => {
        // The user decided about a revision that has been replaced since.
        if (wasChanged !== this.changedRevisions.has(id)) {
          throw new Error('Plugin changed. Reload to retry.');
        }
        return this.toggle(id, action);
      })
    );
  }

  private enqueue(run: () => Promise<void>) {
    // A change by the user takes priority over background downloads.
    this.maintenance?.abort();
    // Keep concurrent toggles in order
    // so two enables cannot import twice or orphan an active lifetime.
    const next = this.transitions
      .then(run)
      // Also after an error, because dependents may have changed before it.
      .finally(() => this.decided.emit());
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
    const stopping = action !== 'enable';
    this.checkRelated(entry.manifest, stopping);
    if (!stopping && this.changedRevisions.has(id)) {
      throw new Error('Plugin changed. Reload to retry.');
    }
    if (stopping && !entry.source.installed) {
      throw new Error('Plugin is not installed');
    }
    try {
      if (stopping) {
        await this.server?.checkInstall();
        this.checkRelated(entry.manifest, true);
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
              this.checkDecision(entry, true);
              const installation = crypto.randomUUID();
              this.options.storage.setItem(`installation:${id}`, installation);
              entry.installation = installation;
            },
            this.account === undefined
          );
          this.checkDecision(entry, true);
          await this.secrets.clear(id, this.account);
          this.clearDeviceData(id);
          this.grants.clear(id);
          this.options.storage.removeItem(`pin:${id}`);
          this.options.storage.removeItem(`rollback:${id}`);
          this.options.storage.setItem(
            `enabled:${id}`,
            `removed:${entry.source.base}`
          );
          this.remember(entry, `removed:${entry.source.base}`);
          entry.source.removed = true;
          entry.source.installed = false;
          entry.source.offlineReady = undefined;
          await this.server?.removeFiles(entry.source.base).catch(console.warn);
        }
      } else if (isStopped(entry.status)) {
        await this.enableEntry(entry, saved);
      }
    } finally {
      // Dependents may already have changed state before a later save failed.
      this.updateReasons();
      this.update();
    }
  }

  /** Stopping also works after this window approved another revision. */
  private checkDecision(entry: Entry, stopping = false) {
    const { source, manifest, installation } = entry;
    const decision = stopping ? this.decision(entry) : source.savedApproval;
    this.server?.checkServer();
    if (
      installation !==
      this.options.storage.getItem(`installation:${manifest.id}`)
    ) {
      throw new Error('Plugin installation changed. Reload to retry.');
    }
    if (
      decision !== undefined &&
      this.options.storage.getItem(`enabled:${manifest.id}`) !== decision
    ) {
      throw new Error('Plugin approval changed. Reload to retry.');
    }
  }

  private checkRelated(manifest: Manifest, stopping = false) {
    // Include disabled entries: another tab may have enabled one since this
    // settings list was rendered. Optional dependencies never block a change.
    const checked = new Set<string>();
    const visit = (id: string) => {
      const entry = this.entries.get(id);
      if (!entry || checked.has(id)) {
        return;
      }
      checked.add(id);
      this.checkDecision(entry, stopping);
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
        const { manifest } = entry;
        if (
          (includeDisabled || this.isOn(entry)) &&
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
    this.checkDecision(entry, true);
    const { id } = entry.manifest;
    const { source } = entry;
    const approval = this.approved(entry);
    await this.options.setEnabled?.(id, false, { ...source, approval });
    this.remember(entry, `disabled:${approval}`);
    source.enabled = false;
    entry.reason = undefined;
    this.dispose(entry);
    entry.status = this.stoppedStatus(entry);
  }

  /** What the next start runs. The user may not have reloaded the app yet. */
  private approved({ manifest, source }: Entry) {
    return this.changedRevisions.get(manifest.id)?.approval ?? source.approval;
  }

  /** What this window last knew to be saved about the plugin. */
  private decision({ manifest, source }: Entry) {
    const changed = this.changedRevisions.get(manifest.id);
    return source.savedApproval === undefined || !changed
      ? source.savedApproval
      : changed.decision;
  }

  private remember({ manifest, source }: Entry, decision: string) {
    const changed = this.changedRevisions.get(manifest.id);
    if (changed) {
      changed.decision = decision;
    } else if (source.savedApproval !== undefined) {
      source.savedApproval = decision;
    }
  }

  private stoppedStatus({ manifest, plugin }: Entry): Entry['status'] {
    return plugin?.configure || this.changedRevisions.has(manifest.id)
      ? 'pending reload'
      : 'disabled';
  }

  /** It runs, or it will once plugins are on again. */
  isOn({ status }: Entry) {
    return (
      isEnabled(status) ||
      (!!this.options.managementOnly && status === 'discovered')
    );
  }

  /**
   * Compare what runs here with what is approved now. Another window may have
   * disabled, removed or updated a plugin, or left the catalog. This one must
   * then stop it at once, without asking.
   */
  reconcile() {
    let moved = false;
    try {
      this.server?.checkServer();
    } catch {
      moved = true;
    }
    const stopped: Entry[] = [];
    let changed = false;
    for (const entry of this.entries.values()) {
      const { source, manifest } = entry;
      const { id } = manifest;
      if (source.savedApproval === undefined) {
        continue;
      }
      const approval = this.approved(entry);
      const saved = this.options.storage.getItem(`enabled:${id}`);
      const reinstalled =
        entry.installation !==
        this.options.storage.getItem(`installation:${id}`);
      if (!moved && !reinstalled && saved === this.decision(entry)) {
        continue;
      }
      const wasOn = this.isOn(entry) || !isStopped(entry.status);
      const wasPending = entry.status === 'pending reload';
      const sameRevision = !moved && !reinstalled;
      if (sameRevision && saved === `disabled:${approval}`) {
        // The same state as if the user had disabled it here.
        this.remember(entry, saved);
        source.installed = true;
        source.enabled = false;
        this.stop(entry, this.stoppedStatus(entry));
      } else if (sameRevision && saved === approval) {
        this.remember(entry, saved);
        source.installed = source.enabled = true;
        source.removed = false;
        this.stop(entry, 'pending reload');
      } else if (wasOn && !(wasPending && entry.lifetime.disposed)) {
        this.stop(entry, 'pending reload');
      } else {
        continue;
      }
      changed = true;
      if (wasOn && !wasPending) {
        stopped.push(entry);
      }
    }
    if (stopped.length) {
      this.showStopped(stopped);
    }
    if (changed) {
      this.updateReasons();
      this.update();
    }
  }

  private stop(entry: Entry, status: Entry['status']) {
    if (!entry.lifetime.disposed) {
      for (const dependent of this.dependents(entry.manifest.id)) {
        // Before the status changes, so that open editors ask for a reload
        // instead of being rebuilt as after a failure.
        this.dispose(dependent);
        this.block(dependent, entry);
      }
      this.dispose(entry);
    }
    entry.status = status;
    entry.reason = undefined;
  }

  // Another window changes several plugins one after the other. Name all of
  // them in one message.
  private showStopped(entries: Entry[]) {
    for (const { manifest } of entries) {
      this.stoppedElsewhere.add(manifest.name);
    }
    const message = I18n['com.affine.plugins.changed-elsewhere']({
      names: [...this.stoppedElsewhere].join(', '),
    });
    const options: NotifyOptions = {
      kind: 'warning',
      durationMs: null,
      action: {
        label: I18n['com.affine.plugins.reload'](),
        run: () => this.unsavedWork.reload(),
      },
    };
    if (this.stopNotice) {
      this.stopNotice.update(message, options);
      return;
    }
    this.stopNotice = notify(message, options, () => {
      this.stopNotice = undefined;
      this.stoppedElsewhere.clear();
    });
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
      .filter(entry => this.isOn(entry))
      .map(({ manifest }) => manifest);
    // One that failed or waits for a reload still gets its IDs at the next
    // start, so it counts until the user disables it. If a running plugin has
    // them now, only that one counts.
    const claimed = [...candidates.values()].filter(({ id }) => {
      const entry = this.requireEntry(id);
      const { manifest, source, status } = entry;
      return (
        this.isOn(entry) ||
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
        if (!this.isOn(dependency)) {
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
      const { approval, apply } = check();
      await apply(check, options);
      source.alternate = undefined;
      const wasOff = source.savedApproval?.startsWith('disabled:');
      const decision = (wasOff ? 'disabled:' : '') + approval;
      this.changedRevisions.set(id, { approval, decision });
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
    this.guard.forget(id);
    entry.crashes = 0;
    const started = [entry];
    await this.restart(entry);
    // Its approved dependents waited for it. A disabled one stays off.
    for (
      let next = this.isOn(entry) && this.nextUnblocked();
      next;
      next = this.nextUnblocked()
    ) {
      started.push(next);
      await this.restart(next);
    }
    if (this.running && !this.options.managementOnly) {
      await this.start();
      if (
        started.some(({ manifest }) =>
          manifest.activation.some(key => key.startsWith('onBlock:'))
        )
      ) {
        this.replayBlocks.emit();
      }
    }
  }

  private async restart(entry: Entry) {
    const { timings, problems, manifest } = entry;
    entry.reason = undefined;
    entry.lifetime = new Lifetime(timings, manifest.id, problems);
    entry.status = 'discovered';
    if (!this.options.managementOnly) {
      await this.configure(entry, 'enable');
    }
  }

  private nextUnblocked() {
    while (true) {
      const issues = this.enableIssues();
      const refused: Entry[] = [];
      for (const entry of this.entries.values()) {
        if (entry.status !== 'blocked') {
          continue;
        }
        if (issues.has(entry.manifest.id)) {
          if (!this.awaitedProvider(entry)) {
            refused.push(entry);
          }
          continue;
        }
        try {
          this.checkDecision(entry);
          return entry;
        } catch {
          // Another window decided about it. reconcile() deals with that.
        }
      }
      // Keep out one at a time, because that can free the IDs of another. Start
      // with the last, so that the first rival wins as it does at startup, and
      // leave those that still need a blocked plugin for later.
      const last =
        refused.findLast(({ manifest }) =>
          Object.keys(manifest.dependencies).every(
            id => this.entries.get(id)?.status !== 'blocked'
          )
        ) ?? refused.at(-1);
      const reason = last && issues.get(last.manifest.id);
      if (!reason) {
        return;
      }
      this.keepOut(last, reason);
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
    this.checkDecision(this.requireEntry(id), true);
    this.preferences.clearDeviceData(id);
    this.guard.forget(id);
  }
}
