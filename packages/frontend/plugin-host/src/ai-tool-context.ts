import type { CustomProperties } from './contributions';
import type { documentHandle } from './doc-handle';
import type { docsAPI } from './docs-api';
import { PluginError } from './errors';
import { type Grants, toolNetwork } from './grants';
import type { localStorageAPI } from './local';
import type { networkAPI } from './net';
import type { Entry } from './plugin';
import type { PluginPreferences } from './preferences';
import type { searchAPI } from './search-api';
import type { AccountSecrets } from './secrets';
import type { WorkspaceBinding } from './workspace';
import type { workspaceStorage } from './workspace-storage';

type Sources = {
  entry: Entry;
  binding: WorkspaceBinding;
  grants: Grants;
  /** Runs what a handler asks of the host. See `AITools.isRunning`. */
  allow<T>(read: () => T): T;
  docs: ReturnType<typeof docsAPI>;
  search: ReturnType<typeof searchAPI>;
  storage: ReturnType<typeof workspaceStorage> & {
    local: ReturnType<typeof localStorageAPI>;
    device: ReturnType<PluginPreferences['deviceStorage']>;
  };
  settings: ReturnType<PluginPreferences['context']>;
  secrets: Pick<AccountSecrets, 'get'>;
  net: Pick<ReturnType<typeof networkAPI>, 'fetch'>;
};

export type ToolCall = {
  /** Aborts when the call is over, for whatever reason. */
  signal: AbortSignal;
  workspaceId: string;
  /** Missing if chat has no note, which only `workspace` tools allow. */
  docId?: string;
  /** The tool declares it and the user has allowed it. */
  network: boolean;
};

export type ToolContext = ReturnType<typeof toolContext>;
/** Without the scope `workspace`, a tool only runs beside a note. */
export type DocumentToolContext = Omit<ToolContext, 'docId'> & {
  readonly docId: string;
};

/**
 * What a tool's handler works with: only methods that read, and only until its
 * call is over. Waiting ends with the call too.
 */
export function toolContext(
  {
    entry,
    binding,
    grants,
    allow,
    docs,
    search,
    storage,
    settings,
    secrets,
    net,
  }: Sources,
  { signal, workspaceId, docId, network }: ToolCall
) {
  const read = <T>(run: () => T) => {
    signal.throwIfAborted();
    return allow(run);
  };
  const later = async <T>(run: () => Promise<T>) => {
    const result = await read(run);
    signal.throwIfAborted();
    return result;
  };
  const until = (other?: AbortSignal | null) =>
    other ? AbortSignal.any([signal, other]) : signal;
  const assertNetwork = () => {
    if (!network) {
      throw new PluginError(
        'permission_denied',
        'Only a tool with network: true can use this'
      );
    }
  };

  const readOnly = (handle: ReturnType<typeof documentHandle>) => {
    // The signal also aborts at the end of the call.
    signal.addEventListener('abort', () => handle.dispose(), { once: true });
    return Object.freeze({
      id: handle.id,
      blocks: () => read(() => handle.blocks()),
      block: (id: string) => read(() => handle.block(id)),
      image: (id: string) => read(() => handle.image(id)),
      textRuns: (id: string) => read(() => handle.textRuns(id)),
      parent: (id: string) => read(() => handle.parent(id)),
      customBlock: <P extends CustomProperties = CustomProperties>(
        id: string
      ) => read(() => handle.customBlock<P>(id)),
      records(id: string) {
        const records = read(() => handle.records(id));
        return {
          keys: () => read(() => records.keys()),
          get: (key: string) => read(() => records.get(key)),
          entries: () => read(() => records.entries()),
        };
      },
    });
  };

  type Docs = typeof docs;
  type Options = { signal?: AbortSignal };
  type Workspace = Parameters<Docs['list']>[0];
  type Local = typeof storage.local;
  type Stored = Awaited<ReturnType<Local['open']>>;

  return Object.freeze({
    signal,
    workspaceId,
    docId,
    get workspace() {
      return read(() => {
        // The workspace itself has the notes, which can be written.
        const { id } = binding.require();
        return { id, activeDocId: binding.activeDocId };
      });
    },
    docs: Object.freeze({
      access: (ws: Workspace, id: string, options?: Options) =>
        later(() => docs.access(ws, id, { signal: until(options?.signal) })),
      canRead: (ws: Workspace, id: string, options?: Options) =>
        later(() => docs.canRead(ws, id, { signal: until(options?.signal) })),
      title: (ws: Workspace, id: string) => read(() => docs.title(ws, id)),
      list: (...args: Parameters<Docs['list']>) =>
        read(() => docs.list(...args)),
      scan: (ws: Workspace, options?: Parameters<Docs['scan']>[1]) =>
        read(() =>
          docs.scan(ws, { ...options, signal: until(options?.signal) })
        ),
      readBlocks: (
        ws: Workspace,
        id: string,
        ids?: string[],
        options?: Parameters<Docs['readBlocks']>[3]
      ) =>
        later(() =>
          docs.readBlocks(ws, id, ids, {
            ...options,
            signal: until(options?.signal),
          })
        ),
      get: (ws: Workspace, id: string, options?: Options) =>
        later(async () =>
          readOnly(await docs.get(ws, id, { signal: until(options?.signal) }))
        ),
      current: (options?: Options) =>
        later(async () => {
          const handle = await docs.current({ signal: until(options?.signal) });
          return handle && readOnly(handle);
        }),
      references: (
        ws: Workspace,
        query?: Parameters<typeof search.references>[1]
      ) =>
        later(() =>
          search.references(ws, { ...query, signal: until(query?.signal) })
        ),
    }),
    search: Object.freeze({
      query: (
        ws: Workspace,
        text: string,
        options?: Parameters<typeof search.query>[2]
      ) =>
        later(() =>
          search.query(ws, text, {
            ...options,
            signal: until(options?.signal),
          })
        ),
    }),
    storage: Object.freeze({
      device: Object.freeze({
        get: (key: string) => read(() => storage.device.get(key)),
        entries: () => read(() => storage.device.entries()),
      }),
      workspace: Object.freeze({
        get: (key: string) => read(() => storage.workspace.get(key)),
        entries: () => read(() => storage.workspace.entries()),
      }),
      user: Object.freeze({
        get: (key: string) => read(() => storage.user.get(key)),
        entries: () => read(() => storage.user.entries()),
      }),
      local: Object.freeze({
        collections: () => later(() => storage.local.collections()),
        open: (name: string, options?: Parameters<Local['open']>[1]) =>
          later(async () => {
            const stored = await storage.local.open(name, options);
            return Object.freeze({
              keys: () => later(() => stored.keys()),
              get: (key: string) => later(() => stored.get(key)),
              history: (key: string) => later(() => stored.history(key)),
              entries: (query?: Parameters<Stored['entries']>[0]) =>
                later(() => stored.entries(query)),
            });
          }),
      }),
      blobs: Object.freeze({
        get: (key: string) => later(() => storage.blobs.get(key)),
      }),
    }),
    settings: Object.freeze({
      get: (key: string, scope?: string) =>
        read(() => settings.get(key, scope)),
    }),
    secrets: Object.freeze({
      get: (key: string) =>
        later(async () => {
          assertNetwork();
          return secrets.get(key);
        }),
    }),
    net: Object.freeze({
      fetch: (url: string | URL, init?: RequestInit) =>
        later(async () => {
          assertNetwork();
          return net.fetch(url, {
            ...init,
            signal: AbortSignal.any([
              until(init?.signal),
              grants.signal(entry, toolNetwork),
            ]),
          });
        }),
    }),
  });
}
