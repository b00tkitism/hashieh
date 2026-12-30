type Owner = { plugin: string; account: string };

// Each request is one object: the app logs plain string arguments of its IPC
// calls, and a value must never reach a log.
export type SecretRequest =
  | { type: 'encrypted' }
  | ({ type: 'get' | 'delete'; key: string } & Owner)
  | ({ type: 'set'; key: string; value: string } & Owner)
  | ({ type: 'keys' } & Owner)
  | { type: 'clear'; plugin: string; account?: string };

export type SecretResponse =
  | { ok: true; encrypted?: boolean; value?: string; keys?: string[] }
  | { ok: false; code: 'quota' | 'unavailable' };

/**
 * One request over the app's own network stack, which CORS does not limit. It
 * carries no cookies or AFFiNE credentials, and never follows a redirect: the
 * page checks each server first. `write` adds to the body before `open`, and
 * each `read` takes what has arrived, so a slow reader holds the server back.
 */
export type NetRequest =
  | { type: 'write'; id: string; data: Uint8Array }
  | {
      type: 'open';
      id: string;
      url: string;
      method: string;
      headers: [string, string][];
    }
  | { type: 'read' | 'close'; id: string };

export type NetResponse =
  | {
      ok: true;
      /** Answers to `open`. */
      status?: number;
      statusText?: string;
      headers?: [string, string][];
      /** Answers to `read`. Left out at the end of the body. */
      data?: Uint8Array;
    }
  | { ok: false; code: 'invalid' | 'timeout' | 'unavailable'; message: string };

export type SignIn = { plugin: string; state: string };

/** Pages that are gone while the app went on, by the name of the page load. */
export type PageCrashes = Record<string, 'crashed' | 'killed'>;

/** Private one-consumer channel to the exact renderer that holds the grant. */
export type SystemShortcutRequest =
  | { type: 'bind'; id: string; keybinding: string; replace?: string }
  | { type: 'wait' | 'release'; id: string };
export type SystemShortcutReply =
  | 'bound'
  | 'conflict'
  | 'unavailable'
  | 'pressed'
  | 'renew'
  | 'closed';
export type SystemShortcutIPC = (
  request: SystemShortcutRequest
) => Promise<SystemShortcutReply>;

/** Only the host and the platform adapter exchange native action IDs. */
export type NativeActionSupport = {
  tray: boolean;
  badge: boolean;
  deepLink: boolean;
  shortcut: boolean;
  sharedFile: boolean;
};
export type NativeActionRegistration =
  | { kind: 'badge'; count: number }
  | {
      kind: 'tray' | 'deepLink' | 'shortcut';
      plugin: string;
      command: string;
      title: string;
    };
export type NativeActionOperation =
  | { type: 'support' | 'incoming' }
  | ({ type: 'bind'; id: string } & NativeActionRegistration)
  | { type: 'wait' | 'release' | 'read'; id: string };
export type NativeActionResponse =
  | { status: 'support'; available: NativeActionSupport }
  | {
      status:
        | 'bound'
        | 'renew'
        | 'pressed'
        | 'closed'
        | 'conflict'
        | 'empty'
        | 'limit'
        | 'unavailable'
        | 'stale';
    }
  | { status: 'incoming'; id: string; name: string; size: number; mime: string }
  | { status: 'read'; id: string; data: string };
export type NativeActionIPC = (
  operation: NativeActionOperation
) => Promise<NativeActionResponse>;
export type NativeActionClient = { send: NativeActionIPC; scheme: string };

/** A native broker owns registration, storage and all device credentials. */
export type RecordPushRequest = {
  origin: string;
  account: string;
  action: 'status' | 'enable' | 'disable';
};
export type RecordPushResponse = {
  native: 'android' | 'linux';
  supported: boolean;
  transport: 'configured' | 'disabled' | 'unavailable';
  permission: 'default' | 'granted' | 'denied' | 'unsupported';
  enabled: boolean;
};
export type RecordPushIPC = (
  request: RecordPushRequest
) => Promise<RecordPushResponse>;

/** Read the local sign-in lifetime without asking for or refreshing a token. */
export type RecordSessionIPC = (request: {
  origin: string;
}) => Promise<{ binding: string; until: number } | null>;

export type DesktopIpc = {
  recordSession?: RecordSessionIPC;
  recordPush?: RecordPushIPC;
  nativeAction: NativeActionIPC;
  systemShortcut: SystemShortcutIPC;
  safeMode(): Promise<boolean>;
  /** Note a crash of this page. Resolves with those of earlier pages. */
  watchPage(page: string): Promise<PageCrashes>;
  secrets(request: SecretRequest): Promise<SecretResponse>;
  net(request: NetRequest): Promise<NetResponse>;
  /** Resolves with the address the provider returned to. */
  waitForCallback(signIn: SignIn): Promise<string | undefined>;
  dropCallback(signIn: SignIn): Promise<void>;
};

export type Desktop = DesktopIpc & {
  /** The URL scheme that opens this build of the app. */
  scheme: string;
};

export function pluginPreload(
  ipc: DesktopIpc,
  scheme: string
): () => Desktop | undefined;
