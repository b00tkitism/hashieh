import type { NativeFileSaver } from '@blocksuite/affine/shared/utils';
import type { GeneralIdentifier } from '@toeverything/infra';
import type { ValidateFunction } from 'ajv';

import type {
  NativeActionClient,
  PageCrashes,
  RecordPushIPC,
  RecordSessionIPC,
  SystemShortcutIPC,
} from '../types/preload';
import type { AIAdapter } from './ai';
import type { ChatAdapter } from './ai-conversation-state';
import type { AIEditAdapter } from './ai-edits';
import type { AIReview } from './ai-proposals';
import type { KeptOff, Page } from './boot-guard';
import type { ConfirmChange } from './confirmed-change';
import type { createContext } from './context';
import type { DatabaseExtensions } from './database-views';
import type { ExtensionRegistry } from './extension-registry';
import type { PermissionRequest } from './grants';
import type { Translations } from './i18n';
import type { IsolatedReview } from './isolated-review';
import type { Json } from './json';
import type { Disposable, Lifetime } from './lifetime';
import type { Manifest, Platform } from './manifest';
import type { SendRequest } from './net';
import type { AuthPlatform } from './oauth';
import type { ErrorLog } from './plugin-errors';
import type { Choice } from './revisions';
import type { scopedContext } from './scoped-notes';
import type { ScopeReview } from './scoped-notes-model';
import type {
  ReferencePage,
  ReferenceQuery,
  SearchOptions,
  SearchPage,
} from './search-query';
import type { Shortcuts } from './shortcuts';
import type { Publisher, PublisherProblem } from './signature';
import type { TaskQueue } from './tasks';
import type { Timings } from './timings';
import type { WorkspaceInfo } from './workspace';

export type DownloadProgress = {
  files: number;
  totalFiles: number;
  /** Decoded bytes so far. The catalog does not list file sizes. */
  bytes: number;
};

export type DownloadOptions = {
  /** Cancelling rejects with the signal's reason and approves nothing. */
  signal?: AbortSignal;
  onProgress?: (progress: DownloadProgress) => void;
};

export type Source = {
  /** Consent is bound to the server and the exact catalog revision. */
  approval: string;
  /** Last observed decision for this account, including an explicit absence. */
  savedApproval?: string | null;
  installed: boolean;
  /**
   * The user decided about some revision and has not removed the plugin. It can
   * then be switched off or removed, whether or not that revision runs here.
   * `installed` is narrower: the decision was about this very revision.
   */
  recorded?: boolean;
  /** Why this revision was chosen. */
  why?: Choice['why'];
  /** The server marked this revision as one that must not run. */
  revoked?: boolean;
  /** SHA-256 of each file, and the approval. A server revokes any of these. */
  hashes?: ReadonlySet<string>;
  /** Who signed this release. Undefined if it is not signed. */
  publisher?: Publisher;
  /** Why the remembered publisher key does not allow this release. */
  publisherIssue?: PublisherProblem;
  /** Loaded in developer mode: never saved, and approved by its access. */
  development?: boolean;
  /** A package supplied and enabled by the application build. */
  deployment?: true;
  /** Keep the user's answer somewhere else than the normal approval. */
  decide?: (enabled: boolean) => void;
  /** Removed catalog entries are offered again only under Add plugin. */
  removed?: boolean;
  /** Only the approval is known. The manifest is a stand-in with its ID. */
  unread?: boolean;
  manifest: unknown;
  /** The texts that its "%key%" strings and ctx.i18n.t read. */
  translations?: Translations;
  base: string;
  schema?: Record<string, unknown>;
  css?: string;
  enabled: boolean;
  assets: Map<string, Blob>;
  /**
   * Download and check every file the app uses. `offlineReady` is false when
   * this device could not save them all, for example because its storage is full.
   */
  verifyFiles?: (
    options?: DownloadOptions
  ) => Promise<{ offlineReady: boolean }>;
  /** Report whether those files are saved, downloading missing ones once. */
  checkOffline?: (signal: AbortSignal) => Promise<boolean>;
  /** Last known result of either check. Undefined until one has finished. */
  offlineReady?: boolean;
  /**
   * The current start is held up by a missing file, the session check or a
   * changed approval. None of these says anything about the plugin's code.
   */
  awaitingFiles?: () => boolean;
  updateFrom?: string;
  previousApproval?: string;
  previousManifest?: Manifest;
  /** Rejects unless the server confirms the account now. */
  checkSession?: () => Promise<void>;
  /** The weaker check for loading code, shared by all plugins at startup. */
  checkImport?: () => Promise<void>;
  /** Keep the version on this device whatever the server lists. */
  keep?: {
    version: string;
    /** When the user approved it here, if that was noted. */
    approvedAt?: number;
    hashes?: Source['hashes'];
    /** Calls `validate` right before it saves. */
    apply: (validate: () => void) => Promise<void>;
  };
  alternate?: {
    action: 'Update' | 'Roll back';
    manifest: Manifest;
    translations?: Translations;
    approval: string;
    /** When the user approved it here, if that was noted. */
    approvedAt?: number;
    hashes?: Source['hashes'];
    publisher?: Publisher;
    publisherIssue?: PublisherProblem;
    /** Why this client cannot run it. */
    issue?: string;
    /** The three steps of `apply`, for several plugins in one change. */
    download?: (options?: DownloadOptions) => Promise<void>;
    /** Throws if the decision changed since this start. */
    check?: () => void;
    /** Only within a catalog transition, after `check`. */
    save?: (enable?: boolean) => void;
    /** Downloads first, then rechecks and saves under the catalog lock. */
    apply: (validate?: () => void, options?: DownloadOptions) => Promise<void>;
  };
  checkApproval?: () => void;
  prepare?: (signal: AbortSignal) => Promise<void>;
  /** Read and check a file that `load` left out. `signal` ends the download. */
  readAsset?: (file: string, signal: AbortSignal) => Promise<Blob>;
  /** Read and check the code that `load` imports, without running any of it. */
  preload?: (signal: AbortSignal) => Promise<void>;
  /** The isolated tier has no module. The host checks both files against
   * the user's exact catalog approval before issuing an identity. */
  isolatedBytes?: (
    signal: AbortSignal
  ) => Promise<{ manifest: Blob; program: Blob }>;
  load: (signal: AbortSignal) => Promise<Plugin>;
};

export type Handler = (...args: unknown[]) => unknown;

/** A command that a running plugin adds, with what it does. */
export type AddedCommand<Args extends unknown[]> = Omit<
  Manifest['contributes']['commands'][number],
  'menus' | 'docs'
> & {
  run(...args: Args): unknown;
};
export type Mount = (
  el: HTMLElement,
  props: Record<string, unknown>
) => Disposable;

export type Plugin = {
  configure?: (
    host: ReturnType<ExtensionRegistry['stable']> &
      Partial<ReturnType<ExtensionRegistry['internals']>>
  ) => unknown;
  activate?: (
    ctx: ReturnType<typeof createContext> | ReturnType<typeof scopedContext>
  ) => unknown;
  /** Convert settings of an older `settingsVersion`. */
  migrateSettings?: (
    values: Record<string, Json>,
    previousSettingsVersion: number
  ) => Record<string, Json>;
};

export type Entry = {
  installation: string | null;
  timings: Timings;
  tasks: TaskQueue;
  /** What its code threw in this page, for the settings and bug reports. */
  problems: ErrorLog;
  manifest: Manifest;
  source: Source;
  lifetime: Lifetime;
  plugin?: Plugin;
  validate?: ValidateFunction;
  status:
    | 'discovered'
    | 'loaded'
    | 'configured'
    | 'active'
    | 'failed'
    /** Approved, but a plugin that it requires does not run. */
    | 'blocked'
    | 'disabled'
    | 'pending reload';
  pending?: Promise<unknown>;
  exports?: unknown;
  reason?: string;
  /** Its files cannot be read now, so it is not running. `reason` says why. */
  unread?: boolean;
  /** Starts in a row that its own code failed. */
  failures: number;
  /** Why it stays off after starts at which the app broke. */
  kept?: KeptOff;
  generation: number;
};

export type Hook<T> = { owner: Entry; fn: T };

export type StorageWatcher = (
  key: string,
  previous: string | null,
  next: string | null
) => void;

/** Report what other windows save, if the storage can tell. */
type Watchable = { watch?(changed: StorageWatcher): void };

/** Uses the current account unless another one is given. */
export type AccountStorage = {
  getItem(key: string, account?: string): string | null;
  setItem(key: string, value: string, account?: string): void;
};

export type Options = {
  /** Features that this client cannot provide, e.g. an earlier test client. */
  unsupportedFeatures?: ReadonlySet<string>;
  /** Trusted adapter in the test kit. No part of it comes from a catalog. */
  isolatedRuntime?: {
    worker: () => Worker;
    review: (question: IsolatedReview) => Promise<boolean>;
  };
  /**
   * Safe mode: list the approved plugins and let the user change them, but
   * never load the code of any plugin.
   */
  managementOnly?: boolean;
  /** How starts are watched. Defaults to the browser's page. */
  page?: Page;
  /** On desktop: note crashes of this page, and tell of earlier ones. */
  systemShortcut?: SystemShortcutIPC;
  nativeActions?: NativeActionClient;
  recordPush?: RecordPushIPC;
  recordSession?: RecordSessionIPC;
  watchPage?: (page: string) => Promise<PageCrashes>;
  /**
   * How long a start waits for plugin files, in milliseconds, before the app
   * opens without the plugins that are not ready. Defaults to 8 seconds.
   */
  bootTimeout?: number;
  /** Waits before each new try to read files that could not be read. */
  retryDelays?: number[];
  platform: Platform;
  version: string;
  modules: Record<string, unknown>;
  /** AFFiNE's service classes, for internals plugins. */
  services?: Record<string, unknown>;
  /** Adds columns and views to databases. Loaded for plugins that have some. */
  databases?: () => Promise<DatabaseExtensions>;
  /** The scopes in which they, and a plugin's own services, are registered. */
  scopes?: Record<string, unknown>;
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> &
    Watchable & {
      /** Without it, unfinished starts go unnoticed. */
      keys?(): string[];
    };
  /**
   * User settings and device storage, when they do not share `storage`. Native
   * clients approve plugins once per device but keep each account's data apart.
   */
  dataStorage?: AccountStorage &
    Watchable & {
      setAccount(id: string): void;
      /** Remove this key for every account on the device. */
      forget(key: string): void;
    };
  auth?: AuthPlatform;
  /** The app's own network stack. The browser's fetch is used without it. */
  net?: SendRequest;
  /** Shows a question. Without it, nothing optional can be allowed. */
  askPermission?: (request: PermissionRequest) => Promise<boolean>;
  /** Host UI only. Never accepts a plugin-provided question or answer. */
  confirmChange?: ConfirmChange;
  /** Trusted app test dialog. No part comes from an extension. */
  reviewNoteScope?: ScopeReview;
  /** Opens a web page outside the app where a link cannot. */
  openExternal?: (url: string) => void;
  ai?: AIAdapter;
  aiConversations?: (account: string) => Promise<ChatAdapter>;
  aiEdits?: AIEditAdapter;
  aiReview?: AIReview;
  nativeSave?: NativeFileSaver;
  timeout?: number;
  palette?: (
    meta: Manifest['contributes']['commands'][number],
    run: (...args: unknown[]) => Promise<void>,
    shortcuts: Shortcuts
  ) => () => void;
  /** Runs a command of the app itself. */
  execute?: (id: string) => unknown;
  /** Every command in the app's registry, also those of plugins. */
  nativeCommands?: () => { id: string; title: string }[];
  /** Undefined when the service does not exist in the current scope. */
  service?: (id: GeneralIdentifier<unknown>) => unknown;
  search?: (
    ws: WorkspaceInfo,
    text: string,
    options: SearchOptions,
    signal: AbortSignal,
    mode?: 'direct'
  ) => Promise<SearchPage>;
  references?: (
    ws: WorkspaceInfo,
    query: ReferenceQuery,
    signal: AbortSignal
  ) => Promise<ReferencePage>;
  watchIndex?: (
    ws: WorkspaceInfo,
    changed: (state: { indexing: boolean }) => void
  ) => () => void;
  setEnabled?: (id: string, enabled: boolean, source: Source) => Promise<void>;
};

export type SlotRegistration = Hook<Mount> & {
  /** Where it mounts, from the owner's manifest. */
  slot: string;
};

export function isEnabled(status: Entry['status']) {
  return status === 'configured' || status === 'active';
}

/** The server offers a version that this client can change to. */
export function hasUpdate({ installed, recorded, alternate }: Source) {
  return (
    (!installed && !!recorded) ||
    (alternate?.action === 'Update' && !alternate.issue)
  );
}

/** Nothing of it runs, and it can be enabled without a reload. */
export function isStopped(status: Entry['status']) {
  return status === 'disabled' || status === 'failed' || status === 'blocked';
}

export function matchesActivation(manifest: Manifest, event: string) {
  const { activation, contributes } = manifest;
  if (activation.includes(event)) {
    return true;
  }
  // Showing a view always starts its plugin, as running a command does.
  if (event.startsWith('onView:')) {
    return contributes.views.some(
      view => event === `onView:${manifest.id}/${view.id}`
    );
  }
  // So does a place for one of its slots, which would stay empty otherwise.
  return contributes.slots.some(slot => event === `onSlot:${slot.slot}`);
}
