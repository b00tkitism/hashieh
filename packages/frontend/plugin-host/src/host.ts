import { I18n } from '@affine/i18n';
import { satisfies } from 'semver';

import { auditActivation, auditGrants } from './access-audit';
import { Actions } from './actions';
import { AIProposals } from './ai-proposals';
import { AITools } from './ai-tools';
import { BootGuard } from './boot-guard';
import type { ListedRevision } from './catalog';
import { catalogTransition, whileUsingFiles } from './catalog-lock';
import { createContext } from './context';
import { Decorations } from './decorations';
import { DocMenus } from './doc-menus';
import { EditorInput } from './editor-input';
import { EditorInstances } from './editor-instances';
import {
  ActivationCycle,
  errorText,
  type ErrorTexts,
  parse,
  PluginError,
  storageError,
} from './errors';
import { ExtensionRegistry } from './extension-registry';
import {
  compatibility,
  type FeatureOverrides,
  featureOverrides,
  supportsPlatform,
} from './feature-compatibility';
import { GlobalSearch } from './global-search';
import { Grants } from './grants';
import { followLanguage, localise } from './i18n';
import { activateIsolated } from './isolated-host';
import { prepareIsolated } from './isolated-package';
import { copy, type Json } from './json';
import { bounded, Lifetime, Signal } from './lifetime';
import { dropLocal } from './local';
import {
  findConflict,
  hostIssue,
  type Manifest,
  manifest as manifestSchema,
  resolvePlugins,
} from './manifest';
import { PluginAuth } from './oauth';
import {
  type AddedCommand,
  type DownloadOptions,
  type Entry,
  type Handler,
  hasUpdate,
  isEnabled,
  isStopped,
  matchesActivation,
  type Options,
  type Plugin,
  type SlotRegistration,
  type Source,
} from './plugin';
import { ErrorLog, isTransient } from './plugin-errors';
import { PluginPreferences } from './preferences';
import { pluginData, type PurgeOptions } from './purge';
import { forgetRecordPages } from './record-offline-storage';
import { rememberRevoked, rememberWithdrawn, revokedIssue } from './revisions';
import { scopedContext } from './scoped-notes';
import type { IndexProvider } from './search';
import { PluginSecrets } from './secrets';
import { PluginEvents } from './services';
import { compileSettings } from './settings-schema';
import { Shortcuts } from './shortcuts';
import { publisherStorageKey } from './signature';
import type { CatalogServer } from './startup';
import { type StalledJobs, TaskQueue } from './tasks';
import { Timings } from './timings';
import type { Notice, NotifyOptions } from './toasts';
import { addStyle, notify } from './ui';
import { UnsavedWork } from './unsaved-work';
import { ViewRegistry } from './view-registry';
import { WorkspaceBinding } from './workspace';
import {
  type OpenPolicyClient,
  WorkspacePolicyGate,
} from './workspace-extension-policy';

type Command = Manifest['contributes']['commands'][number];

const maxStrikes = 3;
/** How long a start may wait for plugin files before it shows the app. */
const bootTimeoutMs = 8_000;
/** Files still get this long after a slow catalog has used up the above. */
const lastWaitMs = 1_000;
/** So does each import, so that one that hangs does not cost the others. */
const lastImportMs = 500;
/** When to try again after files could not be read. */
const retryDelaysMs = [5_000, 30_000, 120_000, 600_000];

/** Whether `job` settles before the deadline. A settled one always counts. */
async function settlesBy(job: Promise<unknown>, deadline: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = job.then(
    () => true,
    () => true
  );
  const late = new Promise<boolean>(resolve => {
    timer = setTimeout(
      () => resolve(false),
      Math.max(0, deadline - performance.now())
    );
  });
  try {
    return await Promise.race([settled, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** It has nothing to do before the app is built. */
const needsNoSetup = ({ configure, migrateSettings }: Plugin) =>
  !configure && !migrateSettings;

/** The device remembers the revision that a plugin needs no setup for. */
const lazyKey = (id: string) => `lazy:${id}`;

/** One plugin in a change that the user approves as a whole. */
export type PlannedChange = {
  id: string;
  /** Change to the version that the server offers, if it offers one. */
  update: boolean;
  /** Run it afterwards. */
  enable: boolean;
};

export type ProposedChange = PlannedChange & {
  because: 'chosen' | 'required' | 'dependent' | 'restored';
  /** Nothing that the user asked for needs it, so it is not ticked at first. */
  optional?: boolean;
};

/** An approved plugin that no longer runs after a change. */
export type BrokenDependent = {
  entry: Entry;
  provider: Manifest;
  range: string;
};

/** How long the code of a developer build may take, breakpoints included. */
const developmentTimeout = 600_000;
const activationTimeoutMs = 10_000;

/** What else is saved about the decisions that end with a removal. */
const removedKeys = [
  'publisher',
  'pin',
  'hold',
  'rollback',
  'approved-at',
  'revoked',
  'notified',
  'stopped-with',
  'lazy',
];

/** Phases that every start repeats. An error in another one is no strike. */
const startPhases = new Set(['load', 'configure', 'setup', 'activate']);

export class Host {
  readonly featureOverrides: FeatureOverrides;
  featureCompatibility(names: readonly string[]) {
    return compatibility(names, this.options.platform, this.featureOverrides);
  }
  clientCompatibility(manifest: Manifest) {
    const support = this.featureCompatibility(manifest.requiredFeatures ?? []);
    const { platform, version } = this.options;
    if (!supportsPlatform(manifest.platforms, platform))
      return {
        ...support,
        supported: false,
        recovery: 'switch-platform' as const,
      };
    if (
      support.supported &&
      hostIssue(manifest, platform, version, this.featureOverrides)
    )
      return {
        ...support,
        supported: false,
        recovery: 'update-client' as const,
      };
    return support;
  }
  readonly actions = new Actions();
  readonly decorations = new Decorations();
  readonly entries = new Map<string, Entry>();
  /** Versions that the server published since this start, by plugin. */
  published: ReadonlyMap<string, ListedRevision> = new Map();
  /** Running plugins that it has stopped listing since this start. */
  unlisted: ReadonlySet<string> = new Set();
  /** Installed plugins that the catalog no longer lists. None of them loads. */
  readonly withdrawn = new Map<string, Entry>();
  readonly errors: ErrorTexts = [];
  readonly binding = new WorkspaceBinding();
  readonly instances = new EditorInstances(this.binding);
  readonly updates = new Signal<void>();
  /** How often the list of plugins is open. */
  lists = 0;
  readonly listOpened = new Signal<void>();
  readonly editorUpdates = new Signal<void>();
  readonly commandRemoved = new Signal<string>();
  readonly replayBlocks = new Signal<void>();
  revision = 0;
  editorRevision = 0;
  mountedEditors = 0;
  needsReload = false;
  readonly globalSearch = new GlobalSearch();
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
  readonly shortcuts: Shortcuts;
  readonly input: EditorInput;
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
  private readonly handlers = new Map<
    string,
    { run: Handler; token: symbol }
  >();
  /** What a starting plugin waits for, besides the plugins it requires. */
  private readonly waits = new Set<{ from: Entry; to: Entry }>();
  /** When activate() of a starting plugin was called. */
  private readonly begun = new WeakMap<Entry, number>();
  /** Settles once the code of an enabled plugin was read, or could not be. */
  readonly loading = new WeakMap<Entry, Promise<void>>();
  readonly pluginEvents = new PluginEvents();
  private readonly preferences: PluginPreferences;
  private transitions = Promise.resolve();
  private maintenance?: AbortController;
  /** Plugins that this start did not wait for. */
  private readonly late = new Set<Entry>();
  /** Why a plugin's code could not be read on demand. */
  private readonly unread = new WeakSet<object>();
  /** Errors that a message has shown already. */
  private readonly told = new WeakSet<object>();
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retries = 0;
  private awaitingNetwork = false;
  /** The settings files and the code of each plugin, read once per lifetime. */
  private readonly prepared = new WeakMap<Lifetime, Promise<void>>();
  private readonly fetched = new WeakMap<Lifetime, Promise<void>>();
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
  /** With the plugin that each is for, if it is for one. */
  private readonly deferredEvents = new Map<string, [string, string?]>();
  /** Suspects of the last unfinished start, one after the other. */
  private turns = Promise.resolve();
  /** Plugins that another window stopped here, and the message about them. */
  private readonly stoppedElsewhere = new Set<string>();
  private stopNotice?: Notice;
  private keptNotice?: Notice;
  /** What to say about a plugin, for as long as it shows just that. */
  private readonly explained = new Map<
    Entry,
    { shown: string; text: () => string }
  >();
  /** Say what is on the screen in another language. */
  private readonly repeat = new Set<() => void>();

  constructor(private readonly options: Options) {
    this.featureOverrides = featureOverrides(options);
    this.shortcuts = new Shortcuts(options.storage);
    this.input = new EditorInput(this.binding, this.actions.selectionChanged);
    this.ai = new AITools(this, options);
    if (options.aiEdits && options.aiReview) {
      const proposals = new AIProposals(
        this,
        options.aiEdits,
        options.aiReview,
        options.storage
      );
      this.proposals = proposals;
      this.ai.prepareProposal = (...args) => proposals.prepare(...args);
    }
    this.guard = new BootGuard(options);
    this.unsavedWork = new UnsavedWork(this.guard);
    this.extensions = new ExtensionRegistry(
      options,
      (entry, reason) => this.fail(entry, reason, 'setup'),
      this.refresh,
      ({ manifest, source }, phase, run) =>
        this.guard.runOnce(manifest.id, source.approval, phase, run),
      entry => ({
        binding: this.binding,
        check: capability => {
          entry.lifetime.assertActive();
          if (capability) {
            this.grants.check(entry, capability);
          }
        },
        mayWrite: () => this.grants.has(entry, 'workspace.write'),
        watchGrants: changed => this.grants.watch(entry, changed),
      })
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
      options.askPermission,
      auditGrants(this)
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
    if (typeof document !== 'undefined') {
      I18n.on?.('languageChanged', this.changeLanguage);
    }
    this.readLanguage = followLanguage(() => this.translations(), this.update);
    this.binding.selected.subscribe(() => {
      this.fire('onDoc').catch(console.error);
    });
  }

  private readonly suspended = new WeakSet<Entry>();
  private startupAwaitingPolicy = false;

  useWorkspacePolicy(open: OpenPolicyClient) {
    const gate = new WorkspacePolicyGate(this.storage, open, () => {
      if (gate.mode === 'ready') {
        for (const entry of this.entries.values()) {
          if (
            (isEnabled(entry.status) ||
              (entry.status === 'discovered' &&
                entry.source.installed &&
                entry.source.enabled)) &&
            gate.decision(entry.manifest) === 'restrict'
          ) {
            // An import in flight still has status 'discovered'. Normal
            // dependent teardown visits enabled renderers only.
            for (const other of this.dependents(entry.manifest.id, true)) {
              if (
                other.status === 'discovered' &&
                other.source.installed &&
                other.source.enabled
              )
                this.block(other, entry);
            }
            this.suspended.add(entry);
            this.stop(entry, 'pending reload');
          }
        }
      }
      if (gate.workspace && gate.allowsView && this.startupAwaitingPolicy) {
        this.startupAwaitingPolicy = false;
        queueMicrotask(() => {
          this.fire('onStartup').catch(console.error);
        });
      }
      this.update();
    });
    this.binding.policy = gate;
    return gate;
  }

  policySuspended(entry: Entry) {
    return entry.status === 'pending reload' && this.suspended.has(entry);
  }

  private policyIssue(manifest: Manifest) {
    const gate = this.binding.policy;
    if (!gate) return;
    if (
      gate.mode === 'checking' ||
      gate.mode === 'offline' ||
      gate.mode === 'unavailable'
    )
      return I18n[`com.affine.plugins.workspace-extensions.${gate.mode}`]();
    if (gate.decision(manifest) === 'restrict')
      return I18n['com.affine.plugins.workspace-extensions.blocked']();
    return;
  }

  /** Reads the texts of plugins again in the current language. */
  private readonly readLanguage?: () => void;
  private *translations() {
    for (const entries of [this.entries, this.withdrawn]) {
      for (const { source } of entries.values()) {
        yield source.translations;
        yield source.alternate?.translations;
      }
    }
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
  get aiAdapter() {
    return this.options.ai;
  }

  get storage() {
    return this.options.storage;
  }

  get recordPush() {
    const { platform, recordPush } = this.options;
    return platform === 'android' || platform === 'desktop'
      ? recordPush
      : undefined;
  }

  get recordSession() {
    const { platform, recordSession } = this.options;
    return platform === 'android' || platform === 'desktop'
      ? recordSession
      : undefined;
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
      if (previous !== this.dataAccount) this.binding.accessChanged.emit();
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
    entry.unread = false;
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
      // A build that is being written fails often, and is soon replaced.
      !entry.source.development &&
      !isTransient(error)
  ) {
    if (entry.status === 'failed' || entry.lifetime.disposed) {
      return;
    }
    entry.problems.report(phase, error);
    entry.status = 'failed';
    this.explain(entry, () => errorText(error));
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
    const name = `${manifest.name} (${manifest.id})`;
    this.explain(entry, () => I18n['com.affine.plugins.blocked']({ name }));
  }

  /** The first plugins start before the texts of the app are there. */
  private explain(entry: Entry, text: () => string) {
    entry.reason = text();
    this.explained.set(entry, { shown: entry.reason, text });
  }

  private readonly changeLanguage = () => {
    for (const [entry, { shown, text }] of this.explained) {
      if (entry.reason === shown) {
        this.explain(entry, text);
      } else {
        this.explained.delete(entry);
      }
    }
    this.updateReasons();
    this.repeat.forEach(run => run());
    this.update();
  };

  /** Show a message, and again in another language if that changes. */
  private say(
    text: () => string,
    options: () => NotifyOptions,
    closed?: () => void
  ) {
    const notice = notify(text(), options(), () => {
      this.repeat.delete(run);
      closed?.();
    });
    const run = () => notice.update(text(), options());
    this.repeat.add(run);
    return notice;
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

  /** What to say about a plugin whose update waits for a decision. */
  private awaitedApproval(entry: Entry) {
    const { id, name, version } = entry.manifest;
    return this.isPaused(entry)
      ? I18n['com.affine.plugins.update.provider']({
          name: `${name} (${id})`,
          version,
        })
      : undefined;
  }

  /** The same about the first provider that needs one. */
  private awaitedProviderApproval({ manifest }: Entry) {
    for (const id of Object.keys(manifest.dependencies)) {
      const provider = this.entries.get(id);
      const reason = provider && this.awaitedApproval(provider);
      if (reason) {
        return reason;
      }
    }
    return undefined;
  }

  /** It is approved, but another version of it waits for a decision. */
  isPaused({ source }: Entry) {
    return (
      !source.installed &&
      !!source.recorded &&
      !source.savedApproval?.startsWith('disabled:')
    );
  }

  /** The host keeps it off after failed or unfinished starts. */
  isSwitchedOff({ failures, kept, source }: Entry) {
    return (failures >= maxStrikes && !source.development) || !!kept;
  }

  /** A developer may stop its code at a breakpoint for a long time. */
  private timeoutFor({ source }: Entry) {
    return source.development
      ? developmentTimeout
      : (this.options.timeout ?? activationTimeoutMs);
  }

  private createEntry(source: Source, manifest: Manifest): Entry {
    const timings = new Timings();
    const problems = new ErrorLog(
      manifest.id,
      manifest.version,
      source.development
    );
    return {
      installation: this.options.storage.getItem(`installation:${manifest.id}`),
      timings,
      tasks: new TaskQueue(timings, this.stalledJobs),
      manifest,
      source,
      problems,
      lifetime: new Lifetime(timings, manifest.id, problems),
      status: 'discovered',
      failures: this.preferences.failures(manifest.id, source),
      kept: this.guard.keepsOff(manifest.id, source.approval),
      generation: 0,
    };
  }

  async load(
    sources: Source[],
    withdrawn: Source[] = [],
    /** When this start began, on the clock of `performance.now()`. */
    since = performance.now()
  ) {
    const candidates = new Map<string, Manifest>();
    const enabledIds: string[] = [];
    const deployed = new Map<string, string>();
    for (const source of sources) {
      const { id } = (source.manifest ?? {}) as Partial<Manifest>;
      if (source.enabled && source.installed && id) {
        enabledIds.push(id);
        if (source.deployment) deployed.set(id, source.approval);
      }
    }
    await this.guard.open(enabledIds, deployed);
    for (const source of sources) {
      try {
        const manifest = localise(
          manifestSchema.parse(source.manifest),
          source.translations
        );
        if (this.entries.has(manifest.id)) {
          throw new Error(`Duplicate plugin ${manifest.id}`);
        }
        const entry = this.createEntry(source, manifest);
        this.entries.set(manifest.id, entry);
        const approved = source.enabled && source.installed;
        if (source.revoked && source.installed) {
          this.explain(entry, I18n['com.affine.plugins.update.revoked']);
        } else if (approved && entry.kept === 'accused') {
          this.explain(entry, I18n['com.affine.plugins.crashed-starts']);
        } else if (approved && !entry.kept && this.isSwitchedOff(entry)) {
          this.explain(entry, I18n['com.affine.plugins.failed-starts']);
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
    for (const source of withdrawn) {
      const parsed = manifestSchema.safeParse(source.manifest);
      if (parsed.success && !this.entries.has(parsed.data.id)) {
        const manifest = localise(parsed.data, source.translations);
        const entry = this.createEntry(source, manifest);
        entry.status = 'disabled';
        this.withdrawn.set(parsed.data.id, entry);
      }
    }
    this.showKeptOff();
    // The approvals were read before the other plugins were looked up.
    this.reconcile();
    // The language can have changed since the catalog was read.
    this.readLanguage?.();
    if (!this.options.managementOnly) {
      const budget = this.options.bootTimeout ?? bootTimeoutMs;
      const deadline = Math.max(
        since + budget,
        performance.now() + Math.min(budget, lastWaitMs)
      );
      await this.configureAll(candidates, deadline);
      this.showLate();
    }
    this.update();
  }

  // A plugin that cannot load leaves its IDs free. Resolve the others again,
  // so that a plugin it kept out runs instead of neither.
  private async configureAll(
    candidates: Map<string, Manifest>,
    deadline: number
  ) {
    const { platform, version } = this.options;
    const { order, failures } = resolvePlugins(
      candidates,
      platform,
      version,
      undefined,
      this.featureOverrides
    );
    for (const [id, reason] of failures) {
      const entry = this.requireEntry(id);
      const provider = this.failedProvider(entry);
      if (provider) {
        this.block(entry, provider);
      } else {
        this.keepOut(entry, this.awaitedProviderApproval(entry) ?? reason);
      }
    }
    const waiting = order
      .map(id => this.requireEntry(id))
      .filter(
        entry =>
          !entry.lifetime.disposed &&
          ['disabled', 'discovered'].includes(entry.status)
      );
    // Read all files at once. Code runs below, in the order of dependencies.
    for (const entry of waiting) {
      this.readFiles(entry, !this.canDefer(entry)).catch(() => {});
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
        await this.configure(entry, 'startup', deadline);
      }
    }
    const loaded = order.filter(id => !this.requireEntry(id).lifetime.disposed);
    if (failures.size && loaded.length < order.length) {
      // Those that run come first, which lets them keep what they claim.
      const remaining = new Map<string, Manifest>();
      for (const id of [...loaded, ...failures.keys()]) {
        remaining.set(id, this.requireEntry(id).manifest);
      }
      await this.configureAll(remaining, deadline);
    }
  }

  /** Plugins that the user has on, and that failed starts keep off. */
  keptOff() {
    const kept = [...this.entries.values()].filter(
      ({ source, status, kept }) =>
        source.installed &&
        source.enabled &&
        !source.revoked &&
        status === 'disabled' &&
        kept
    );
    const held = kept.filter(({ kept }) => kept === 'held');
    return { held, accused: kept.filter(entry => !held.includes(entry)) };
  }

  /** The next start of the app runs these again. */
  turnOnAgain(entries: Entry[]) {
    for (const entry of entries) {
      if (entry.source.deployment && entry.failures >= maxStrikes) {
        this.preferences.record(entry, 0);
      }
    }
    return this.guard.forget(...entries.map(({ manifest }) => manifest.id));
  }

  /** A deployment has no settings fallback. Offer recovery once per launch
   * while a package remains off. Dismissing it never retries the same code. */
  private showKeptOff() {
    const { held, accused } = this.keptOff();
    const names = accused.map(({ manifest }) => manifest.name).join(', ');
    const failed = [...this.entries.values()].filter(
      ({ source, status, kept, failures }) =>
        source.deployment &&
        source.installed &&
        source.enabled &&
        !source.revoked &&
        status === 'disabled' &&
        !kept &&
        failures >= maxStrikes
    );
    const deployed =
      failed.length > 0 ||
      [...held, ...accused].some(entry => entry.source.deployment);
    if (!deployed && (!this.guard.isNews || !(held.length || names))) return;
    this.keptNotice = this.say(
      () =>
        [
          names && I18n['com.affine.plugins.crashed-notice']({ names }),
          held.length && I18n['com.affine.plugins.unclear-notice'](),
          ...failed.map(
            ({ manifest }) =>
              manifest.name + ': ' + I18n['com.affine.plugins.failed-starts']()
          ),
        ]
          .filter(Boolean)
          .join('\n'),
      () => ({
        kind: 'warning',
        durationMs: null,
        action: {
          label: I18n['com.affine.plugins.start-again'](),
          // Of these, nothing speaks against those that are held.
          run: async () => {
            await this.turnOnAgain(
              held.length ? held : [...accused, ...failed]
            );
            await this.unsavedWork.reload();
          },
        },
      }),
      deployed ? undefined : () => void this.guard.told()
    );
  }

  /**
   * The user looks at the list of plugins, where it says the same as these
   * notices. They would only cover what they ask for. Call the result when the
   * list closes.
   */
  showList() {
    this.lists++;
    this.keptNotice?.dispose();
    this.listOpened.emit();
    return () => {
      this.lists--;
    };
  }

  private showLate() {
    const names = [...this.late]
      // Another window may have stopped one since.
      .filter(({ lifetime }) => !lifetime.disposed)
      .map(({ manifest }) => manifest.name)
      .join(', ');
    if (names) {
      this.say(
        () => I18n['com.affine.plugins.slow-start']({ names }),
        () => ({ kind: 'warning' })
      );
    }
  }

  /**
   * Its code can wait until something activates it: an event, a command, a
   * view or an AI tool. It declares nothing for the editor, and this very
   * revision exported no `configure` or `migrateSettings` when it last ran on
   * this device.
   */
  private canDefer({ manifest, source }: Entry) {
    const { commands, views, slots, aiTools, blockFlavours, inlineAttributes } =
      manifest.contributes;
    return (
      manifest.tier !== 'isolated' &&
      !blockFlavours.length &&
      !inlineAttributes.length &&
      !!(
        manifest.activation.length ||
        commands.length ||
        views.length ||
        slots.length ||
        aiTools.length
      ) &&
      this.options.storage.getItem(lazyKey(manifest.id)) === source.approval
    );
  }

  private rememberSetup({ manifest, source }: Entry, plugin: Plugin) {
    const key = lazyKey(manifest.id);
    try {
      if (needsNoSetup(plugin)) {
        this.options.storage.setItem(key, source.approval);
      } else {
        this.options.storage.removeItem(key);
      }
    } catch (error) {
      // The next start loads it before the app again.
      console.warn(error);
    }
  }

  /**
   * Read what a plugin needs before its code can run, and with `code` the code
   * itself. None of it runs here. A failed read is tried again when asked.
   */
  private readFiles(entry: Entry, code: boolean): Promise<void> {
    const { lifetime, source, timings } = entry;
    const { prepare, preload } = source;
    const { timeout } = this.options;
    const settings = this.once(this.prepared, lifetime, () =>
      prepare
        ? timings.measure('prepare', () =>
            bounded(() => prepare(lifetime.signal), timeout)
          )
        : Promise.resolve()
    );
    if (!code || !preload) {
      return settings;
    }
    return this.once(this.fetched, lifetime, () =>
      settings.then(() => {
        lifetime.assertActive();
        return timings.measure('fetch', () =>
          bounded(() => preload(lifetime.signal), timeout)
        );
      })
    );
  }

  private once(
    jobs: WeakMap<Lifetime, Promise<void>>,
    lifetime: Lifetime,
    start: () => Promise<void>
  ) {
    let job = jobs.get(lifetime);
    if (!job) {
      job = start();
      jobs.set(lifetime, job);
      job.catch(() => jobs.delete(lifetime));
    }
    return job;
  }

  /** Import the plugin's code. Its first module statements run here. */
  private async importPlugin(entry: Entry, phase: 'load' | 'activate') {
    const { manifest, lifetime, source, timings } = entry;
    const plugin = await this.guard.run(
      manifest.id,
      source.approval,
      phase,
      () =>
        timings.measure('load', () =>
          bounded<Plugin>(
            () =>
              manifest.tier === 'isolated'
                ? prepareIsolated(this, entry, lifetime.signal)
                : source.load(lifetime.signal),
            this.timeoutFor(entry)
          )
        )
    );
    if (lifetime.disposed || entry.lifetime !== lifetime) {
      return;
    }
    if (
      manifest.capabilities.includes('notes.scoped') &&
      (plugin.configure || plugin.migrateSettings)
    )
      throw new PluginError(
        'invalid',
        'Scoped note commands cannot configure services or migrate settings'
      );
    entry.plugin = plugin;
    this.rememberSetup(entry, plugin);
    return plugin;
  }

  /** The code of a plugin that the start left for later. */
  private async loadDeferred(entry: Entry) {
    await this.readFiles(entry, true);
    const plugin = await this.importPlugin(entry, 'activate');
    if (plugin?.configure) {
      // Only if it exports another thing than it did before.
      this.stop(entry, 'pending reload');
      this.update();
      notify(I18n['com.affine.plugins.reload-notice']());
      throw new PluginError('unavailable', 'Reload to start this plugin.');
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

  /** Also finds plugins that the server no longer lists. */
  private requireKnown(id: string) {
    return this.withdrawn.get(id) ?? this.requireEntry(id);
  }

  private async configure(
    entry: Entry,
    phase: 'startup' | 'enable',
    deadline?: number
  ) {
    const { manifest, lifetime, source } = entry;
    const { id } = manifest;
    // Development reloads and re-enabling a plugin can enter here directly.
    const unavailable = hostIssue(
      manifest,
      this.options.platform,
      this.options.version,
      this.featureOverrides
    );
    if (unavailable) {
      this.keepOut(entry, unavailable);
      return;
    }
    let step = 'load';
    try {
      let postpone = false;
      for (const required of Object.keys(manifest.dependencies)) {
        const dependency = this.requireEntry(required);
        if (
          this.late.has(dependency) &&
          dependency.status === 'pending reload'
        ) {
          postpone = true;
        } else if (!isEnabled(dependency.status)) {
          this.block(entry, dependency);
          return;
        }
      }
      // A plugin enabled now runs at once, to say whether it needs a reload.
      const deferred = phase === 'startup' && this.canDefer(entry);
      const files = this.readFiles(entry, !deferred);
      if (
        postpone ||
        (deadline !== undefined && !(await settlesBy(files, deadline)))
      ) {
        // The download goes on, so that the next start finds the files.
        files.catch(error => console.warn(error));
        this.leaveForReload(entry, lifetime);
        return;
      }
      await files;
      if (lifetime.disposed || entry.lifetime !== lifetime) return;
      lifetime.assertActive();
      if (manifest.contributes.settings) {
        if (!source.schema) {
          throw new Error('Missing settings schema');
        }
        entry.validate = compileSettings(
          source.schema,
          manifest.capabilities.includes('storage')
        );
      }
      if (deferred) {
        this.registerCommands(entry);
        if (source.css !== undefined) {
          addStyle(lifetime, source.css);
        }
        entry.status = 'configured';
        this.observeWhileEnabled();
        return;
      }
      if (phase === 'startup') {
        // The session lookup has its own limit and all imports share it, so it
        // does not count against the time that one import gets. The import
        // asks again, which is where a changed account stops it.
        await source.checkImport?.().catch(() => {});
        lifetime.assertActive();
      }
      const imported = this.importPlugin(entry, 'load');
      if (deadline !== undefined) {
        const grace = Math.min(
          this.options.bootTimeout ?? bootTimeoutMs,
          lastImportMs
        );
        const until = Math.max(deadline, performance.now() + grace);
        if (!(await settlesBy(imported, until))) {
          this.leaveForReload(entry, lifetime);
          // The import keeps its own limit, so one that never ends counts.
          imported.catch(error => {
            if (entry.lifetime === lifetime) {
              this.fail(entry, error, step);
            }
          });
          return;
        }
      }
      const plugin = await imported;
      if (!plugin) {
        return;
      }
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
              this.timeoutFor(entry)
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
      if (entry.lifetime === lifetime && !lifetime.disposed) {
        // Someone else owns the ID, which says nothing about this plugin's code.
        const conflict =
          error instanceof PluginError && error.code === 'conflict';
        this.fail(entry, error, step, conflict ? false : undefined);
      }
    }
  }

  /** This start goes on without the plugin, which runs after a reload. */
  private leaveForReload(entry: Entry, lifetime: Lifetime) {
    // Another window may have stopped it while the start waited.
    if (lifetime.disposed || entry.lifetime !== lifetime) {
      return;
    }
    this.late.add(entry);
    entry.status = 'pending reload';
    const names = entry.manifest.name;
    this.explain(entry, () => I18n['com.affine.plugins.slow-start']({ names }));
  }

  private registerCommands(entry: Entry) {
    for (const command of entry.manifest.contributes.commands) {
      entry.lifetime.add(this.connect(entry, command), 'host:command');
    }
  }

  private connect(entry: Entry, command: Command) {
    const { manifest } = entry;
    const { id } = command;
    const owner = this.commands.get(id);
    if (owner) {
      // resolvePlugins() reports this before the plugin loads.
      throw new PluginError(
        'conflict',
        `Command ${id} belongs to ${owner.manifest.id}`
      );
    }
    const run = async (...args: unknown[]) => {
      try {
        await this.execute(id, ...args);
      } catch (error) {
        // Not twice, if the plugin has just said it.
        if (!this.told.delete(error as object)) {
          notify(`${manifest.name}: ${errorText(error)}`);
        }
      }
    };
    // First, because it refuses an ID that a command of the app has.
    const off = this.options.palette?.(command, run, this.shortcuts);
    const cleanups = [
      this.actions.register(command),
      this.shortcuts.register(command),
      () => this.commands.delete(id),
    ];
    this.commands.set(id, entry);
    return () => {
      off?.();
      cleanups.forEach(cleanup => cleanup());
    };
  }

  /**
   * Add a command that the manifest cannot know, such as one for each saved
   * template. It lasts until the plugin stops or disposes of it.
   */
  addCommand<Args extends unknown[]>(
    entry: Entry,
    options: AddedCommand<Args>
  ) {
    const { run, ...declared } = options;
    // The same rules as in a manifest, also for the permissions it needs.
    const { contributes } = parse(manifestSchema, {
      ...entry.manifest,
      contributes: { commands: [declared] },
    });
    const [command] = contributes.commands;
    const { id, menus, docs } = command;
    if (typeof run !== 'function' || menus || docs) {
      throw new PluginError(
        'invalid',
        'An added command needs run, and cannot have menus or docs'
      );
    }
    const disconnect = this.connect(entry, command);
    this.handlers.set(id, { run: run as Handler, token: Symbol() });
    this.update();
    return entry.lifetime.add(() => {
      disconnect();
      this.handlers.delete(id);
      this.commandRemoved.emit(id);
      this.update();
    }, 'command');
  }

  /** The commands of a plugin, with those that it added while running. */
  commandsOf(entry: Entry) {
    const { commands } = entry.manifest.contributes;
    const added = [...this.commands].flatMap(([id, owner]) =>
      owner === entry ? (this.actions.get(id) ?? []) : []
    );
    return [...new Set([...commands, ...added])];
  }

  ownsCommand(entry: Entry, id: string) {
    return this.commands.get(id) === entry;
  }

  async start() {
    if (this.options.managementOnly) {
      return;
    }
    this.reconcile();
    this.running = true;
    // All events that have happened fire together, so that a slow plugin holds
    // back only those that depend on it, which activate() waits for.
    const events = [...this.deferredEvents.values(), ['onStartup'] as [string]];
    this.deferredEvents.clear();
    if (this.binding.current) {
      events.push(['onWorkspace']);
    }
    if (this.binding.activeDocId) {
      events.push(['onDoc']);
    }
    await Promise.all(events.map(event => this.fire(...event)));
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

  /**
   * Start the plugins that wait for this event. With `only`, those that merely
   * have a slot of this kind stay as they are, except this one.
   */
  async fire(event: string, only?: string) {
    if (!this.running) {
      if (/^on(?:Block|Slot|View):/.test(event)) {
        this.deferredEvents.set(`${event} ${only ?? ''}`, [event, only]);
      }
      return;
    }
    if (event === 'onStartup' && this.binding.policy) {
      const gate = this.binding.policy;
      if (gate.mode === 'checking') await gate.settled();
      if (!gate.allowsView) {
        this.startupAwaitingPolicy = true;
        return;
      }
    }
    const ids = [...this.entries.values()]
      .filter(
        entry =>
          entry.status === 'configured' &&
          matchesActivation(entry.manifest, event) &&
          (!only ||
            entry.manifest.id === only ||
            entry.manifest.activation.includes(event))
      )
      .map(entry => entry.manifest.id);
    // The app broke while these started. One at a time shows which it was.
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
      this.guard.expect(id);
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
    this.guard.expect(id, false);
    this.update();
  }

  /** Plugins that start later than the others, one after the other. */
  get waitingForTurn() {
    return this.guard.waiting
      .map(id => this.requireEntry(id))
      .filter(({ status }) => status === 'configured');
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
    const gate = this.binding.policy;
    if (gate?.mode === 'checking') await gate.settled();
    const entry = this.entries.get(id);
    if (!entry || !isEnabled(entry.status)) {
      throw new PluginError('unavailable', `${id} unavailable`);
    }
    gate?.assert(entry.manifest);
    if (!this.clientCompatibility(entry.manifest).supported) {
      throw new PluginError(
        'unavailable',
        `${id} requires a compatible client`
      );
    }
    if (entry.pending) {
      return entry.pending;
    }
    const generation = entry.generation;
    this.begun.delete(entry);
    entry.pending = Promise.resolve()
      .then(async () => {
        for (const dependency of Object.keys(entry.manifest.dependencies)) {
          await this.activate(dependency);
        }
        if (generation !== entry.generation) {
          throw new PluginError('unavailable', 'Activation canceled');
        }
        if (!entry.plugin) {
          await this.loadDeferred(entry);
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
              bounded(() => {
                this.begun.set(entry, performance.now());
                if (entry.manifest.tier === 'isolated')
                  return activateIsolated(this, entry, this.options);
                return entry.plugin?.activate?.(this.context(entry));
              }, this.timeoutFor(entry))
            )
        );
        if (generation !== entry.generation) {
          throw new PluginError('unavailable', 'Activation canceled');
        }
        entry.exports = result;
        entry.status = 'active';
        entry.failures = 0;
        if (entry.unread) {
          entry.unread = false;
          entry.reason = undefined;
          this.retries = 0;
        }
        this.preferences.record(entry, 0);
        // Nothing can be written on a published page, so a plugin that has to
        // convert its data hears of the update again.
        if (!this.isShared) {
          this.preferences.recordActivation(entry);
          auditActivation(this, entry);
        }
        this.update();
        return result;
      })
      .catch(err => {
        if (generation === entry.generation) {
          // Only files are missing for now, its own or those of a provider.
          // The next call tries again.
          if (
            this.unread.has(err as object) ||
            (!entry.plugin && this.isUnread(entry, err))
          ) {
            entry.pending = undefined;
            this.showUnread(entry, err);
          } else {
            this.fail(entry, err, 'activate');
          }
        }
        throw err;
      });
    return entry.pending;
  }

  private isUnread({ source }: Entry, error: unknown) {
    return !!source.awaitingFiles?.() || isTransient(error);
  }

  /**
   * Say why a plugin does not run while its files cannot be read. It stays
   * ready to start.
   */
  private showUnread(entry: Entry, error: unknown) {
    // Otherwise a provider has thrown it, which has said so itself.
    const own = !this.unread.has(error as object);
    if (own && typeof error === 'object' && error) {
      this.unread.add(error);
    }
    this.explain(entry, () => errorText(error));
    // Only once: an open view tries again whenever something changes.
    if (!entry.unread) {
      entry.unread = true;
      this.retries = 0;
      if (own) {
        entry.problems.report('load', error);
        notify(`${entry.manifest.name}: ${entry.reason}`, { kind: 'warning' });
        if (typeof error === 'object' && error) {
          this.told.add(error);
        }
      }
      this.update();
    }
    this.retryLater();
  }

  // An event such as onStartup does not come twice, so the host tries again.
  private retryLater() {
    if (!this.awaitingNetwork) {
      this.awaitingNetwork = true;
      globalThis.addEventListener?.('online', () => {
        this.retries = 0;
        this.retryUnread();
      });
    }
    const ms = (this.options.retryDelays ?? retryDelaysMs)[this.retries];
    if (this.retryTimer !== undefined || ms === undefined) {
      return;
    }
    this.retryTimer = setTimeout(() => {
      this.retries++;
      this.retryUnread();
    }, ms);
    // A test run in Node may end meanwhile.
    (this.retryTimer as { unref?: () => void }).unref?.();
  }

  private retryUnread() {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    for (const [id, entry] of this.entries) {
      if (entry.unread && entry.status === 'configured') {
        // activate() shows the reason and plans the next try.
        this.activate(id).catch(() => {});
      }
    }
  }

  context(entry: Entry) {
    entry.lifetime.assertActive();
    if (entry.manifest.tier === 'isolated')
      throw new PluginError(
        'permission_denied',
        'An isolated program has no in-page context'
      );
    if (entry.manifest.capabilities.includes('notes.scoped'))
      return scopedContext(this, entry, this.options);
    return createContext(this, entry, this.options, this.preferences);
  }

  registerHandler(entry: Entry, id: string, handler: Handler) {
    if (this.commands.get(id) !== entry || this.handlers.has(id)) {
      throw new PluginError('invalid', `Duplicate or undeclared command ${id}`);
    }
    this.handlers.set(id, { run: handler, token: Symbol() });
    return entry.lifetime.add(() => {
      this.handlers.delete(id);
      this.commandRemoved.emit(id);
      if (this.actions.extras.groups.size) this.actions.redraw.emit();
    }, 'command');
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
      return this.executeNative(id, args);
    }
    await this.startOwner(id, () => this.activate(owner.manifest.id));
    return this.runHandler(owner, id, args);
  };

  /** Distinguish two registrations of the same manifest command or function. */
  commandRegistration(id: string) {
    return this.handlers.get(id)?.token;
  }

  commandOwner(id: string) {
    return this.commands.get(id);
  }

  /** Commands of the app itself. Those of plugins are in `actions`. */
  nativeCommands() {
    const commands = this.options.nativeCommands?.() ?? [];
    return commands.filter(({ id }) => !this.commands.has(id));
  }

  executeNative(id: string, args: unknown[]) {
    const { execute, nativeCommands } = this.options;
    if (
      !execute ||
      (nativeCommands && !this.nativeCommands().some(item => item.id === id))
    ) {
      throw new PluginError('not_found', `Unknown command: ${id}`);
    }
    if (args.length) {
      throw new PluginError(
        'invalid',
        `${id} belongs to the app and takes no arguments`
      );
    }
    return execute(id);
  }

  /**
   * Start what a plugin has asked for. If that waits for the plugin, which is
   * starting itself, activate() must not wait for it: both would time out. A
   * click or an event may, and nothing tells the two apart. So wait, but give
   * up while activate() has time left to go on without it.
   */
  async activateFor(
    caller: Entry,
    target: Entry,
    what: string
  ): Promise<unknown> {
    const { id } = target.manifest;
    if (!this.isStarting(caller) || target.status === 'active') {
      return this.activate(id);
    }
    const work = [this.activate(id)];
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (this.waitsFor(target, caller)) {
      // Another one in the circle may have begun earlier, and ends earlier.
      const begun = [...this.entries.values()]
        .filter(entry => this.isStarting(entry) && this.waitsFor(entry, caller))
        .map(entry => this.begun.get(entry) ?? performance.now());
      // Not the longer time of a build in development, whose author waits.
      const patience = (this.options.timeout ?? activationTimeoutMs) / 2;
      const left = Math.min(...begun) + patience - performance.now();
      work.push(
        new Promise((_, reject) => {
          const error = new ActivationCycle(
            'unavailable',
            `${what} unavailable until activation finishes. activate() of ${caller.manifest.id} must not wait for it.`,
            { provider: id }
          );
          timer = setTimeout(() => reject(error), Math.max(left, 0));
        })
      );
    }
    const wait = { from: caller, to: target };
    this.waits.add(wait);
    try {
      return await Promise.race(work);
    } finally {
      clearTimeout(timer);
      this.waits.delete(wait);
    }
  }

  private isStarting({ status, pending }: Entry) {
    return status === 'configured' && !!pending;
  }

  private waitsFor(entry: Entry, target: Entry, seen = new Set<Entry>()) {
    if (entry === target) {
      return true;
    }
    if (entry.status === 'active' || seen.has(entry)) {
      return false;
    }
    seen.add(entry);
    const next = Object.keys(entry.manifest.dependencies).flatMap(
      id => this.entries.get(id) ?? []
    );
    for (const { from, to } of this.waits) {
      if (from === entry) {
        next.push(to);
      }
    }
    return next.some((item): boolean => this.waitsFor(item, target, seen));
  }

  /** Start the owner of a command, and what waits for that command. */
  async startOwner(id: string, start: () => Promise<unknown>) {
    const started = start();
    // Direct plugin execution bypasses the app's command registry. Activation
    // is shared with the registry notification when invoked via the palette.
    void this.fire('onCommand:' + id).catch(console.error);
    await started;
  }

  async runHandler(owner: Entry, id: string, args: unknown[]) {
    const handler = this.handlers.get(id)?.run;
    if (!handler) {
      throw new PluginError('unavailable', `No handler for ${id}`);
    }
    const run = owner.lifetime.timed(`command:${id.slice(0, 150)}`, async () =>
      handler(...args)
    );
    return run();
  }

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
      this.binding.policy?.assert(entry.manifest, true);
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
    const stopping = action !== 'enable';
    const entry = stopping ? this.requireKnown(id) : this.requireEntry(id);
    this.checkRelated(entry.manifest, stopping);
    if (!stopping && this.changedRevisions.has(id)) {
      throw new Error('Plugin changed. Reload to retry.');
    }
    if (stopping && !entry.source.installed && !entry.source.recorded) {
      throw new Error('Plugin is not installed');
    }
    // It was never saved, and its data belongs to the installed version.
    if (action === 'remove' && entry.source.development) {
      throw new PluginError(
        'unavailable',
        'Leave developer mode before you remove this plugin.'
      );
    }
    try {
      if (stopping) {
        await this.server?.checkInstall();
        this.checkRelated(entry.manifest, true);
        for (const dependent of this.dependents(id)) {
          await this.disable(dependent);
          // Offered again together with this one.
          this.options.storage.setItem(
            `stopped-with:${dependent.manifest.id}`,
            id
          );
        }
        await this.disable(entry);
        this.options.storage.removeItem(`stopped-with:${id}`);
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
          for (const key of removedKeys) {
            this.options.storage.removeItem(`${key}:${id}`);
          }
          this.options.storage.setItem(
            `enabled:${id}`,
            `removed:${entry.source.base}`
          );
          this.remember(entry, `removed:${entry.source.base}`);
          entry.source.removed = true;
          entry.source.installed = false;
          entry.source.recorded = false;
          entry.source.offlineReady = undefined;
          this.withdrawn.delete(id);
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
      const entry = this.entries.get(id) ?? this.withdrawn.get(id);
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

  /**
   * What the next start runs. The user may not have reloaded the app yet, or
   * have decided about the listed update.
   */
  private approved({ manifest, source }: Entry) {
    const changed = this.changedRevisions.get(manifest.id)?.approval;
    const paused = source.installed ? undefined : source.previousApproval;
    return changed ?? paused ?? source.approval;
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
      // Another window can only have approved what this entry shows.
      const approval = source.installed
        ? this.approved(entry)
        : source.approval;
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
  enableIssues(
    /** Other versions, as if the user had already changed to them. */
    replacements: readonly Manifest[] = [],
    /** Plugins that the user turns on in the same change. */
    enabling: ReadonlySet<string> = new Set()
  ) {
    const candidates = new Map<string, Manifest>();
    for (const [key, entry] of this.entries) {
      candidates.set(key, entry.manifest);
    }
    for (const manifest of replacements) {
      candidates.set(manifest.id, manifest);
    }
    const { platform, version } = this.options;
    const running = [...this.entries.values()]
      .filter(entry => this.isOn(entry))
      .map(({ manifest }) => manifest);
    // One that failed or waits for a reload still gets its IDs at the next
    // start, so it counts until the user disables it. If a running plugin has
    // them now, only that one counts.
    const claimed = [...candidates.values()].filter(candidate => {
      const { id } = candidate;
      if (
        candidate.requiredFeatures &&
        !this.featureCompatibility(candidate.requiredFeatures).supported
      )
        return false;
      const entry = this.requireEntry(id);
      const { manifest, source, status } = entry;
      return (
        enabling.has(id) ||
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
      claimed,
      this.featureOverrides
    );
    for (const id of order) {
      const { dependencies } = candidates.get(id) ?? { dependencies: {} };
      for (const dep of Object.keys(dependencies)) {
        const dependency = this.requireEntry(dep);
        if (!this.isOn(dependency) && !enabling.has(dep)) {
          failures.set(
            id,
            this.awaitedApproval(dependency) ??
              `Enable ${dependency.manifest.name} (${dep}) first`
          );
          break;
        }
      }
    }
    for (const [id, { source }] of this.entries) {
      if (replacements.some(next => next.id === id)) {
        continue;
      }
      if (source.revoked) {
        failures.set(id, I18n['com.affine.plugins.update.revoked']());
      } else if (source.publisherIssue) {
        failures.set(
          id,
          I18n[`com.affine.plugins.publisher.${source.publisherIssue}`]()
        );
      }
    }
    if (this.binding.policy) {
      for (const [id, manifest] of candidates) {
        const issue = this.policyIssue(manifest);
        if (issue) failures.set(id, issue);
      }
    }
    return failures;
  }

  /** What a change to this version alone would keep from running. */
  revisionIssues(id: string, next: Manifest) {
    const issues = this.enableIssues([next]);
    return [this.requireEntry(id), ...this.dependents(id)].flatMap(
      ({ manifest }) => {
        const reason = issues.get(manifest.id);
        return reason ? [`${manifest.name}: ${reason}`] : [];
      }
    );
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
      this.binding.policy?.assert(next.manifest, true);
      this.checkRelated(next.manifest);
      const issue = next.issue ?? this.revisionIssues(id, next.manifest)[0];
      if (issue) {
        throw new Error(issue);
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

  /** The version that a change leads to. */
  private target({ id, update }: PlannedChange) {
    const { manifest, source } = this.requireEntry(id);
    const { alternate } = source;
    return update && alternate?.action === 'Update'
      ? { manifest: alternate.manifest, alternate }
      : { manifest };
  }

  private plan(change: string | PlannedChange): PlannedChange {
    if (typeof change !== 'string') {
      return change;
    }
    const entry = this.requireEntry(change);
    const { source } = entry;
    // Of a plugin that runs, only another version can be meant. Asking for one
    // that cannot run here says why.
    const update =
      hasUpdate(source) ||
      (this.isOn(entry) && source.alternate?.action === 'Update');
    // An update does not turn on what the user has turned off.
    const enable = !update || !source.savedApproval?.startsWith('disabled:');
    return { id: change, update, enable };
  }

  /** What has to be turned on or updated so that this plugin can run. */
  private requirements(change: PlannedChange): PlannedChange[] {
    if (!change.enable) {
      return [];
    }
    const { dependencies } = this.target(change).manifest;
    return Object.entries(dependencies).flatMap(([id, range]) => {
      const provider = this.entries.get(id);
      if (!provider) {
        return [];
      }
      const next = this.target({ id, update: true, enable: true }).manifest;
      const update =
        !satisfies(provider.manifest.version, range) &&
        satisfies(next.version, range);
      return update || !this.isOn(provider)
        ? [{ id, update, enable: true }]
        : [];
    });
  }

  /**
   * What belongs to a change of these plugins, for the user to review: the
   * plugins they require, updates of dependents that need the new version, and
   * dependents that were turned off together with one of them. Whatever needs
   * more than the user asked for is optional, together with what it needs.
   */
  proposeChanges(ids: readonly (string | PlannedChange)[]) {
    const { storage } = this.options;
    const found = new Map<string, ProposedChange>();
    const add = (
      planned: PlannedChange,
      because: ProposedChange['because'],
      optional = false
    ) => {
      const known = found.get(planned.id);
      const update = planned.update || !!known?.update;
      const enable = planned.enable || !!known?.enable;
      if (
        known &&
        ((optional && !known.optional) ||
          (update === known.update && enable === known.enable))
      ) {
        return;
      }
      const change = {
        because,
        optional,
        ...known,
        id: planned.id,
        update,
        enable,
      };
      found.set(planned.id, change);
      for (const required of this.requirements(change)) {
        add(required, 'required', optional);
      }
    };
    const chosen = ids.map(change => this.plan(change));
    for (const planned of chosen) {
      found.set(planned.id, { ...planned, because: 'chosen' });
    }
    for (const required of chosen.flatMap(item => this.requirements(item))) {
      add(required, 'required');
    }
    for (const planned of found.values()) {
      const { id, version } = this.target(planned).manifest;
      for (const entry of this.dependents(id, true)) {
        const range = entry.manifest.dependencies[id];
        if (!range || !hasUpdate(entry.source)) {
          continue;
        }
        const change = this.plan(entry.manifest.id);
        const next = this.target(change).manifest.dependencies[id];
        if (next === undefined || satisfies(version, next)) {
          add(change, 'dependent', true);
        }
      }
    }
    let waiting = [...this.entries].flatMap(([id, { source }]) => {
      const provider = storage.getItem(`stopped-with:${id}`);
      const isUnchanged =
        source.installed &&
        storage.getItem(`enabled:${id}`) === `disabled:${source.approval}`;
      return provider && isUnchanged && found.get(provider)?.enable
        ? [{ id, update: false, enable: true }]
        : [];
    });
    // One can require another one, in any order.
    for (let count = -1; count !== waiting.length;) {
      count = waiting.length;
      waiting = waiting.filter(change => {
        const settled = [...found.values()].filter(item => !item.optional);
        if (this.checkChanges([...settled, change]).issues.length) {
          return true;
        }
        add(change, 'restored');
        return false;
      });
    }
    for (const change of waiting) {
      add(change, 'restored', true);
    }
    return [...found.values()];
  }

  /** Why these changes cannot be made together, and what they would stop. */
  checkChanges(changes: readonly (string | PlannedChange)[]) {
    const plan = changes.map(change => this.plan(change));
    const targets = plan.map(change => ({
      ...change,
      ...this.target(change),
    }));
    const changed = new Set(plan.map(({ id }) => id));
    const failures = this.enableIssues(
      targets.flatMap(({ manifest, alternate }) =>
        alternate ? [manifest] : []
      ),
      new Set(plan.filter(({ enable }) => enable).map(({ id }) => id))
    );
    const { platform, version } = this.options;
    const issues = targets.flatMap(({ id, enable, manifest, alternate }) => {
      const { source } = this.requireEntry(id);
      const issue =
        this.policyIssue(manifest) ??
        alternate?.issue ??
        (enable || (!alternate && source.revoked)
          ? failures.get(id)
          : hostIssue(manifest, platform, version, this.featureOverrides));
      return issue ? [`${manifest.name}: ${issue}`] : [];
    });
    const broken: BrokenDependent[] = [];
    const stopped = new Set<string>();
    const visit = (provider: Manifest, runs: boolean) => {
      for (const entry of this.entries.values()) {
        const { source, manifest } = entry;
        const range = manifest.dependencies[provider.id];
        if (
          range &&
          !changed.has(manifest.id) &&
          !stopped.has(manifest.id) &&
          source.installed &&
          source.enabled &&
          !(runs && satisfies(provider.version, range))
        ) {
          stopped.add(manifest.id);
          broken.push({ entry, provider, range });
          visit(manifest, false);
        }
      }
    };
    for (const { manifest } of targets) {
      visit(manifest, true);
    }
    return { issues, broken };
  }

  /** Whether this change works together with everything that it needs. */
  canChange(change: string | PlannedChange) {
    const needed = this.proposeChanges([change]).filter(
      ({ optional }) => !optional
    );
    return !this.checkChanges(needed).issues.length;
  }

  /**
   * Approve several plugins at once. An ID stands for the update that is
   * offered for that plugin, or else for turning it on. Every file is checked
   * before the first approval changes. If one plugin cannot be changed, none is.
   * Updates take effect with the next start, so the app reloads once for all of
   * them: see `reloadNeeded`.
   */
  applyChanges(
    changes: readonly (string | PlannedChange)[],
    options?: DownloadOptions
  ): Promise<void> {
    return this.enqueue(async () => {
      if (this.options.managementOnly) {
        throw new PluginError('unavailable', 'Plugins are off');
      }
      const { storage } = this.options;
      const planned = new Map(
        changes.map(change => this.plan(change)).map(item => [item.id, item])
      );
      const checkTogether = () => {
        const { issues } = this.checkChanges([...planned.values()]);
        if (issues.length) {
          throw new PluginError('unavailable', issues.join('\n'));
        }
      };
      checkTogether();
      // Providers first, which is also the order in which they start.
      const items = [...planned.keys()]
        .flatMap(id => this.withDependencies(id))
        .filter((id, index, all) => all.indexOf(id) === index)
        .flatMap(id => {
          const change = planned.get(id);
          return change
            ? [
                {
                  ...change,
                  ...this.target(change),
                  entry: this.requireEntry(id),
                  saved: storage.getItem(`enabled:${id}`),
                },
              ]
            : [];
        });
      const check = () => {
        for (const { id, manifest, alternate, saved } of items) {
          if (
            this.changedRevisions.has(id) ||
            saved !== storage.getItem(`enabled:${id}`)
          ) {
            throw new PluginError(
              'stale',
              'Plugin approval changed. Reload to retry.'
            );
          }
          this.checkRelated(manifest);
          alternate?.check?.();
        }
        checkTogether();
      };
      check();
      await this.server?.checkInstall();
      await whileUsingFiles(async () => {
        for (const { entry, manifest, alternate } of items) {
          const { source } = entry;
          options?.signal?.throwIfAborted();
          try {
            if (alternate) {
              await alternate.download?.(options);
            } else {
              const saved = await source.verifyFiles?.(options);
              source.offlineReady = saved?.offlineReady ?? source.offlineReady;
            }
          } catch (error) {
            options?.signal?.throwIfAborted();
            throw new PluginError(
              error instanceof PluginError ? error.code : 'unavailable',
              `${manifest.name}: ${errorText(error)}`,
              { cause: error }
            );
          }
        }
        await catalogTransition(async () => {
          await this.server?.checkInstall();
          options?.signal?.throwIfAborted();
          check();
          await this.saveTogether(items);
        });
      });
      const updates = items.some(
        ({ entry, alternate }) => alternate || entry.source.previousApproval
      );
      const starting: Entry[] = [];
      for (const { id, entry, alternate, enable } of items) {
        const wasStopped = isStopped(entry.status);
        if (alternate) {
          const { approval } = alternate;
          const decision = (enable ? '' : 'disabled:') + approval;
          this.changedRevisions.set(id, { approval, decision });
          entry.source.alternate = undefined;
          entry.source.keep = undefined;
        } else {
          this.approve(entry, enable);
        }
        if (enable && wasStopped) {
          entry.reason = undefined;
          if (updates) {
            this.dispose(entry);
            entry.status = 'pending reload';
          } else {
            starting.push(entry);
          }
        }
      }
      try {
        await this.launch(starting);
      } finally {
        this.updateReasons();
        this.update();
      }
    });
  }

  /** Save every approval or, if storage refuses one, none of them. */
  private async saveTogether(
    items: (PlannedChange & {
      entry: Entry;
      alternate?: Source['alternate'];
    })[]
  ) {
    const { storage } = this.options;
    const before = items.flatMap(({ id }) =>
      ['enabled', ...removedKeys].map(key => {
        const name = `${key}:${id}`;
        return [name, storage.getItem(name)] as const;
      })
    );
    try {
      for (const { id, enable, entry, alternate } of items) {
        this.binding.policy?.assert(
          alternate?.manifest ?? entry.manifest,
          true
        );
        if (alternate) {
          alternate.save?.(enable);
        } else {
          await this.options.setEnabled?.(id, enable, entry.source);
        }
      }
      for (const { entry, alternate } of items)
        this.binding.policy?.assert(
          alternate?.manifest ?? entry.manifest,
          true
        );
    } catch (error) {
      // Remove everything first, so that the rest fits again.
      for (const [key] of before) {
        storage.removeItem(key);
      }
      for (const [key, value] of before) {
        if (value !== null) {
          storage.setItem(key, value);
        }
      }
      throw storageError(error);
    }
  }

  /**
   * Ask the server what it lists now. This reads the catalog's index and no
   * plugin files. New versions are offered after a reload; a version that the
   * server revoked stops at once, and stays off on the next offline start. A
   * plugin that the server withdrew stops with the next start, also offline.
   */
  async checkForUpdates() {
    const server = this.server;
    const listed = await server?.listed();
    if (!server || !listed) {
      return;
    }
    // Another window may have chosen another server meanwhile.
    server.checkServer();
    const published = new Map<string, ListedRevision>();
    const unlisted = new Set<string>();
    const stopped: Entry[] = [];
    // The next start may be offline, with a catalog from before this answer. It
    // may also run a revision that is not loaded here.
    const remember = (id: string, { base }: Source) => {
      const { storage } = this.options;
      const hashes = listed.revoked.get(id);
      if (hashes?.length) {
        rememberRevoked(storage, id, hashes);
      }
      rememberWithdrawn(storage, id, base, !listed.ids.has(id));
    };
    for (const [id, { source }] of this.withdrawn) {
      remember(id, source);
    }
    for (const [id, entry] of this.entries) {
      const { source, status } = entry;
      // The catalog says nothing about a developer build.
      if (source.development) {
        continue;
      }
      const { alternate, keep } = source;
      const hashes = listed.revoked.get(id) ?? [];
      const isRevoked = (revision?: Pick<Source, 'hashes'>) =>
        hashes.some(hash => revision?.hashes?.has(hash));
      if (isRevoked(source) && !source.revoked) {
        forgetRecordPages(this.storage, id);
        source.revoked = true;
        if (source.installed && !isStopped(status)) {
          stopped.push(entry);
        }
      }
      if (alternate && isRevoked(alternate)) {
        alternate.issue = revokedIssue;
      }
      if (isRevoked(keep)) {
        source.keep = undefined;
        if (!source.installed) {
          source.why = 'revoked';
        }
      }
      if (!source.recorded && !source.installed) {
        continue;
      }
      remember(id, source);
      const revision = listed.revisions.get(id);
      const known = [
        source.approval,
        source.previousApproval,
        source.alternate?.approval,
        this.changedRevisions.get(id)?.approval,
      ];
      if (revision && !known.includes(revision.approval)) {
        published.set(id, revision);
      } else if (!listed.ids.has(id)) {
        unlisted.add(id);
      }
    }
    this.published = published;
    this.unlisted = unlisted;
    for (const entry of stopped) {
      this.stop(entry, 'pending reload');
      entry.reason = I18n['com.affine.plugins.update.revoked']();
    }
    if (stopped.length) {
      this.updateReasons();
    }
    this.update();
  }

  /** The user approved another version, which the next start runs. */
  get reloadNeeded() {
    return (
      this.changedRevisions.size > 0 ||
      [...this.entries.values()].some(
        entry =>
          entry.status === 'pending reload' &&
          !(this.policySuspended(entry) && this.policyIssue(entry.manifest))
      )
    );
  }

  /**
   * The user accepts that a new release is not from the publisher of the one
   * they approved: it is signed with another key, or not at all. This approves
   * nothing. The release is offered as usual after a reload.
   */
  trustPublisher(id: string) {
    return this.enqueue(() =>
      catalogTransition(async () => {
        const entry = this.requireEntry(id);
        const { source } = entry;
        const next = source.publisherIssue ? source : source.alternate;
        if (!next?.publisherIssue) {
          throw new Error('Plugin changed. Reload to retry.');
        }
        await this.server?.checkInstall();
        this.checkDecision(entry);
        this.options.storage.setItem(
          publisherStorageKey(id),
          next.publisher?.key ?? ''
        );
        this.update();
      })
    );
  }

  /** The key that this account expects the plugin's releases to be signed with. */
  publisherKey(id: string) {
    return this.options.storage.getItem(publisherStorageKey(id)) || undefined;
  }

  /** Keep the version on this device whatever the server lists from now on. */
  keepVersion(id: string) {
    return this.enqueue(async () => {
      const entry = this.requireEntry(id);
      const { keep } = entry.source;
      const check = () => {
        if (!keep || keep !== entry.source.keep) {
          throw new Error('Plugin changed. Reload to retry.');
        }
        return keep;
      };
      const { apply } = check();
      this.checkRelated(entry.manifest);
      await apply(check);
      entry.source.keep = undefined;
      if (entry.source.installed) {
        entry.source.why = 'held';
      } else {
        // The version that the user keeps loads with the next start.
        entry.status = 'pending reload';
      }
      this.update();
    });
  }

  private async enableEntry(entry: Entry, saved?: string | null) {
    const { id } = entry.manifest;
    const key = `enabled:${id}`;
    await this.server?.checkInstall();
    // A queued transition or an answer of the server can change eligibility
    // after confirmation.
    const reason = this.enableIssues().get(id);
    if (reason) {
      throw new Error(reason);
    }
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
    this.binding.policy?.assert(entry.manifest, true);
    await this.options.setEnabled?.(id, true, entry.source);
    try {
      this.binding.policy?.assert(entry.manifest, true);
    } catch (error) {
      if (saved === null || saved === undefined) this.storage.removeItem(key);
      else this.storage.setItem(key, saved);
      throw error;
    }
    this.approve(entry);
    await this.launch([entry]);
  }

  /**
   * Replace a developer mode plugin with its new build. Resolves to false if
   * only a reload can do that, because the editor or another plugin holds on
   * to the build that runs.
   */
  async reloadDevelopment(source: Source) {
    let replaced: Entry | undefined;
    let active = false;
    await this.enqueue(async () => {
      const manifest = localise(
        manifestSchema.parse(source.manifest),
        source.translations
      );
      const { id } = manifest;
      const entry = this.entries.get(id);
      const editor = ({ contributes }: Manifest) =>
        contributes.blockFlavours.length || contributes.inlineAttributes.length;
      if (!entry?.source.development || !source.development) {
        return;
      }
      // Nothing of it was loaded and nothing will be, so nothing holds on.
      const idle =
        entry.status === 'disabled' &&
        !entry.plugin &&
        !(source.installed && source.enabled);
      if (
        !idle &&
        (entry.plugin?.configure ||
          editor(entry.manifest) ||
          editor(manifest) ||
          // The core services are loaded only when the page starts.
          (manifest.tier === 'internals' &&
            !Object.keys(this.options.services ?? {}).length) ||
          entry.status === 'pending reload' ||
          this.dependents(id).length)
      ) {
        return;
      }
      if (source.installed && source.enabled)
        this.binding.policy?.assert(manifest, true);
      active = entry.status === 'active';
      this.dispose(entry);
      replaced = this.createEntry(source, manifest);
      this.entries.set(id, replaced);
      replaced.status = 'disabled';
      try {
        if (source.installed && source.enabled) {
          await this.launch([replaced]);
        }
      } finally {
        this.updateReasons();
        this.update();
      }
    });
    if (!replaced) {
      return false;
    }
    // It ran because of something that may not happen again.
    if (active && isEnabled(replaced.status)) {
      await this.activate(replaced.manifest.id).catch(console.warn);
    }
    // The new build may turn out to need `configure`.
    return replaced.status !== 'pending reload';
  }

  /** The listed revision of this plugin has just been saved as approved. */
  private approve(entry: Entry, enabled = true) {
    const { source, manifest } = entry;
    if (source.savedApproval !== undefined) {
      source.savedApproval = (enabled ? '' : 'disabled:') + source.approval;
    }
    source.installed = true;
    source.recorded = true;
    source.enabled = enabled;
    source.removed = false;
    source.keep = undefined;
    this.options.storage.removeItem(`stopped-with:${manifest.id}`);
    this.preferences.record(entry, 0);
    entry.failures = 0;
    // Reloading the app waits for this.
    this.guard.forget(manifest.id).catch(console.warn);
    entry.kept = undefined;
  }

  /** Start these in the given order, and everything that waited for them. */
  private async launch(entries: Entry[]) {
    const started = [...entries];
    for (const entry of entries) {
      await this.restart(entry);
    }
    // Their approved dependents waited for them. A disabled one stays off.
    for (
      let next =
        entries.some(entry => this.isOn(entry)) && this.nextUnblocked();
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
    this.binding.policy?.assert(manifest, true);
    this.suspended.delete(entry);
    entry.reason = undefined;
    entry.lifetime = new Lifetime(timings, manifest.id, problems);
    entry.status = 'discovered';
    if (!this.options.managementOnly) {
      const loading = this.configure(entry, 'enable');
      this.loading.set(entry, loading);
      await loading;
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

  /** Whether a newer version of the plugin has workspace settings of its own. */
  hasNewerSettings(id: string) {
    return this.preferences.hasNewer(this.requireEntry(id));
  }

  /** Why these settings cannot be saved, for the form. */
  settingErrors(id: string, values: Record<string, Json>) {
    const { validate } = this.requireEntry(id);
    return !validate || validate(copy(values)) ? [] : (validate.errors ?? []);
  }

  save(id: string, values: Record<string, Json>, workspace = false) {
    const entry = this.requireEntry(id);
    this.checkDecision(entry);
    this.preferences.save(entry, values, workspace);
  }

  /** The secrets of a plugin for the settings form, as `ctx.secrets` has them. */
  settingSecrets(id: string, lifetime = new Lifetime()) {
    const entry = this.requireEntry(id);
    const checkInstallation = () => this.checkDecision(entry);
    // Also for a plugin that failed, perhaps because its key is missing.
    const check = () => {
      checkInstallation();
      this.grants.check(entry, 'storage');
    };
    return this.secrets.context(id, lifetime, check, checkInstallation);
  }

  /** What a plugin keeps in the open workspace while it is off. */
  pluginData(id: string, options: Omit<PurgeOptions, 'check'>) {
    const check = () => {
      const status = this.entries.get(id)?.status;
      if (status && (isEnabled(status) || status === 'pending reload')) {
        throw new PluginError('unavailable', 'Turn the plugin off first');
      }
    };
    return pluginData(this.binding, id, { ...options, check });
  }

  clearDeviceData(id: string) {
    this.checkDecision(this.requireKnown(id), true);
    this.grants.forgetFolders(id);
    this.grants.forgetDrafts(id);
    forgetRecordPages(this.storage, id);
    this.preferences.clearDeviceData(id);
    this.guard.forget(id).catch(console.warn);
  }
}
