import type { AccessContext } from './access-session';
import { combinedSearch } from './combined-search';
import { PluginError } from './errors';
import type { Host } from './host';
import { abortable } from './lifetime';
import { pluginLog } from './log';
import type { Entry, Options } from './plugin';
import { callSignal, isDenied } from './read-permission';
import { type ContentRequest, type IndexProvider, listen } from './search';
import type {
  ReferencePage,
  ReferenceQuery,
  SearchOptions,
  SearchPage,
} from './search-query';
import type { WorkspaceInfo } from './workspace';

type Provide = (
  request: ContentRequest & { signal: AbortSignal }
) => string | Promise<string>;

export type ContentProvider = {
  id: string;
  version: number;
  flavours?: string[];
  provide: Provide;
};

/** Text for the index comes from the window, where the plugins run. */
export function connectIndex(host: Host) {
  const index = listen(
    () => host.binding.current?.id,
    () => [...host.providers],
    {
      storage: host.storage,
      starting(id) {
        const entry = host.entries.get(id);
        return (
          !!entry?.source.enabled &&
          entry.status !== 'active' &&
          entry.status !== 'disabled'
        );
      },
    }
  );
  const subscriptions = [
    host.providerUpdates.subscribe(index.announce),
    host.updates.subscribe(index.announce),
    host.binding.opened.subscribe(index.announce),
    host.binding.closed.subscribe(index.announce),
    host.staleText.subscribe(index.invalidate),
  ];
  return () => {
    for (const unsubscribe of subscriptions) {
      unsubscribe();
    }
    index();
  };
}

export function searchAPI(
  host: Host,
  entry: Entry,
  options: Options,
  check: () => void,
  access: AccessContext
) {
  const combined = combinedSearch(access, options.search);
  const { binding } = host;
  const { lifetime, manifest } = entry;
  const log = pluginLog(manifest.id);
  const registered = new Map<string, IndexProvider>();
  const problems = { failed: 0, truncated: 0 };

  // The short form. A new release of the plugin counts as a new version.
  function unnamed(provide: Provide) {
    let next = 0;
    while (registered.has(`default-${next}`)) {
      next++;
    }
    return {
      id: `default-${next}`,
      version: manifest.version,
      flavours: undefined,
      provide,
    };
  }

  async function query<T>(
    ws: WorkspaceInfo,
    external: AbortSignal | undefined,
    run: ((signal: AbortSignal) => Promise<T>) | undefined,
    keep: (page: T, visible: (id: string) => boolean) => T
  ) {
    check();
    const workspace = binding.require(ws);
    if (!run) {
      throw new PluginError('unavailable', 'Search unavailable');
    }
    const validate = () => {
      check();
      if (binding.workspace !== workspace) {
        throw new PluginError('closed', 'Closed workspace');
      }
    };
    external?.throwIfAborted();
    const signal = callSignal(binding, lifetime, external);
    const page = await abortable(signal, run(signal)).catch(error => {
      validate();
      if (signal.aborted || error instanceof PluginError) {
        throw error;
      }
      throw new PluginError('unavailable', 'The index did not answer', {
        cause: error,
      });
    });
    validate();
    // Notes can go to Trash or be refused while the index answers.
    return keep(
      page,
      id => binding.hasDocument(id) && !isDenied(binding, workspace, id)
    );
  }

  return {
    problems,
    query(
      ws: WorkspaceInfo,
      text: string,
      queryOptions: SearchOptions = {}
    ): Promise<SearchPage> {
      if (queryOptions.prefer === 'combined')
        return combined(ws, text, queryOptions);
      const { search } = options;
      return query(
        ws,
        queryOptions.signal,
        search && (signal => search(ws, text, queryOptions, signal)),
        (page, visible) => {
          const items = page.items.filter(({ docId }) => visible(docId));
          // Plugins built before pages existed iterate over the result.
          return Object.defineProperty({ ...page, items }, Symbol.iterator, {
            value: () => items[Symbol.iterator](),
          });
        }
      );
    },
    references(
      ws: WorkspaceInfo,
      referenceQuery: ReferenceQuery = {}
    ): Promise<ReferencePage> {
      const { references } = options;
      return query(
        ws,
        referenceQuery.signal,
        references && (signal => references(ws, referenceQuery, signal)),
        (page, visible) => ({
          ...page,
          items: page.items.filter(
            ({ docId, targetDocId }) => visible(docId) && visible(targetDocId)
          ),
        })
      );
    },
    onDidChangeIndex(
      ws: WorkspaceInfo,
      callback: (state: { indexing: boolean }) => void
    ) {
      check();
      const workspace = binding.require(ws);
      if (!options.watchIndex) {
        throw new PluginError('unavailable', 'Search unavailable');
      }
      const notify = lifetime.timed('event:search.index', callback);
      const off = options.watchIndex(ws, state => {
        if (binding.workspace === workspace) {
          try {
            void Promise.resolve(notify(state)).catch(log.error);
          } catch (error) {
            log.error(error);
          }
        }
      });
      const close = binding.closed.subscribe(() => subscription.dispose());
      const subscription = lifetime.add(() => {
        off();
        close();
      }, 'event:search.index');
      return subscription;
    },
    registerContentProvider(provider: ContentProvider | Provide) {
      check();
      const { id, version, flavours, provide } =
        typeof provider === 'function' ? unnamed(provider) : provider;
      if (typeof id !== 'string' || !/^[\w.:-]{1,160}$/.test(id)) {
        throw new PluginError('invalid', 'Search providers need an ID');
      }
      if (registered.has(id)) {
        throw new PluginError('invalid', `Duplicate search provider ${id}`);
      }
      if (
        typeof provider !== 'function' &&
        (!Number.isSafeInteger(version) || Number(version) < 0)
      ) {
        throw new PluginError(
          'invalid',
          'The version of a search provider is a whole number'
        );
      }
      if (typeof provide !== 'function') {
        throw new PluginError('invalid', 'Search providers need provide()');
      }
      if (
        flavours !== undefined &&
        (!Array.isArray(flavours) ||
          !flavours.every(flavour => typeof flavour === 'string'))
      ) {
        throw new PluginError('invalid', 'flavours is a list of block types');
      }
      const reported = new Set<string>();
      const item: IndexProvider = {
        owner: entry,
        id,
        version,
        flavours: flavours && [...flavours],
        fn: lifetime.timed('search:content', provide),
        report(problem, detail) {
          problems[problem]++;
          // The count says how many. One example is enough to find the cause.
          if (!reported.has(problem)) {
            reported.add(problem);
            if (problem === 'failed') {
              log.error(`Search provider ${id} failed.`, detail);
            } else {
              const { docId, blockId } = detail as ContentRequest;
              log.warn(
                `Search provider ${id} gave over 100,000 characters for one block. The rest is not searchable.`,
                { docId, blockId }
              );
            }
          }
        },
      };
      registered.set(id, item);
      host.providers.add(item);
      const { dispose } = lifetime.add(() => {
        registered.delete(id);
        host.providers.delete(item);
        host.providerUpdates.emit();
      }, 'search-provider');
      host.providerUpdates.emit();
      return {
        dispose,
        invalidate(docIds?: string[]) {
          check();
          if (registered.get(id) === item) {
            host.staleText.emit(docIds && [...docIds]);
          }
        },
      };
    },
  };
}
