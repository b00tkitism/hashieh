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

export type SignIn = { plugin: string; state: string };

export type DesktopIpc = {
  safeMode(): Promise<boolean>;
  secrets(request: SecretRequest): Promise<SecretResponse>;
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
