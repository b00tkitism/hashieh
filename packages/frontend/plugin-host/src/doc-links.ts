import type { DataContext } from './doc-handle';
import { services } from './doc-writes';
import { PluginError } from './errors';
import type { WorkspaceInfo } from './workspace';

type Mode = 'page' | 'edgeless';
type Link = { doc: string; block?: string; element?: string; mode?: Mode };

// These places have the same kind of address as a note.
const places = new Set(['chat', 'home', 'journals', 'search', 'settings']);

export function linksAPI(context: Pick<DataContext, 'binding' | 'check'>) {
  const { binding, check } = context;
  return {
    link(ws: WorkspaceInfo, target: Link): string {
      check();
      const core = services(context, binding.require(ws));
      const { doc, block, element, mode } = target;
      const given = [block, element].filter(id => id !== undefined);
      if (
        [doc, ...given].some(id => typeof id !== 'string' || !id) ||
        // Several IDs are written with commas between them.
        given.some(id => id.includes(',')) ||
        (mode !== undefined && mode !== 'page' && mode !== 'edgeless')
      ) {
        throw new PluginError('invalid', 'Expected a note, a block and a mode');
      }
      const url = core.link({ doc, block, element, mode });
      if (!url) {
        throw new PluginError('unavailable', 'This app has no address');
      }
      return url;
    },
    parseLink(url: string) {
      check();
      const parsed = services(context, binding.require()).parseLink(
        String(url)
      );
      if (!parsed?.workspaceId || !parsed.docId) {
        return;
      }
      const doc = decode(parsed.docId);
      const workspace = decode(parsed.workspaceId);
      if (!doc || !workspace || places.has(doc)) {
        return;
      }
      return {
        workspace,
        doc,
        blocks: parsed.blockIds ?? [],
        elements: parsed.elementIds ?? [],
        ...(parsed.mode && { mode: parsed.mode }),
      };
    },
  };
}

function decode(part: string) {
  try {
    return decodeURIComponent(part);
  } catch {
    return undefined;
  }
}
