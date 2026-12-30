import type { AccessContext } from './access-session';
import { parse, PluginError } from './errors';
import { loadResults } from './global-search-page';
import {
  expired,
  type GlobalQuery,
  options,
  provider,
  type ResultProvider,
} from './global-search-types';
import { Signal } from './lifetime';
import { isEnabled } from './plugin';
import type { ReferenceData } from './record-references-live';

export type ResultSource = {
  key: string;
  generation: number;
  extension: string;
  label: string;
  filters: ResultProvider['filters'];
  available: (workspace: string) => boolean;
  load: (
    workspace: string,
    request: GlobalQuery
  ) => ReturnType<typeof loadResults>;
};

const stopped = () =>
  new PluginError('closed', 'Search source is no longer available');

/** Only the host's global search UI receives the set of sources. No other
 * extension can query a provider, its output or the user's search history. */
export class GlobalSearch {
  private readonly registered = new Map<string, ResultSource>();
  private revision = 0;
  private readonly changed = new Signal<void>();
  readonly watch = this.changed.subscribe;
  readonly version = () => this.revision;

  sources(workspace: string) {
    return [...this.registered.values()].filter(source =>
      source.available(workspace)
    );
  }
  register(context: AccessContext, input: unknown, records: ReferenceData) {
    const { host, entry, check } = context;
    const { manifest, lifetime } = entry;
    check('search.provide');
    const spec = parse(provider, input);
    const key = JSON.stringify([manifest.id, spec.id]);
    if (this.registered.has(key))
      throw new PluginError('invalid', 'Duplicate search source');
    if (
      [...this.registered.values()].filter(
        source => source.extension === manifest.id
      ).length >= 4
    )
      throw new PluginError('limit', 'Up to four search sources per extension');
    let generation = new AbortController();
    const available = (workspace: string) =>
      this.registered.get(key) === source &&
      isEnabled(entry.status) &&
      !lifetime.disposed &&
      host.entries.get(manifest.id) === entry &&
      host.grants.has(entry, 'search.provide') &&
      host.binding.current?.id === workspace &&
      !host.binding.workspace?.openOptions?.isSharedMode;
    const source: ResultSource = {
      key,
      generation: this.revision + 1,
      extension: manifest.id,
      label: spec.label,
      filters: spec.filters,
      available,
      async load(workspace, request) {
        if (!available(workspace)) throw stopped();
        const opts = parse(options, request);
        if (
          opts.filter &&
          !spec.filters.some(filter => filter.id === opts.filter)
        )
          throw new PluginError('invalid', 'Unknown filter');
        return loadResults(
          context,
          workspace,
          spec,
          opts,
          generation.signal,
          records
        );
      },
    };
    const update = () => {
      this.revision++;
      this.changed.emit();
    };
    const invalidate = () => {
      if (this.registered.get(key) !== source) return;
      const previous = generation;
      generation = new AbortController();
      source.generation = this.revision + 1;
      previous.abort(expired());
      update();
    };
    this.registered.set(key, source);
    const off = host.grants.watch(entry, invalidate);
    const { dispose } = lifetime.add(() => {
      off();
      this.registered.delete(key);
      generation.abort(stopped());
      update();
    }, 'search:results');
    update();
    return { dispose, invalidate };
  }
}
