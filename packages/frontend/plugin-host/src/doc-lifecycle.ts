import * as Y from 'yjs';
import type { z } from 'zod';

import { referencesOf } from './block-references';
import { type NewBlock, newBlocks } from './block-types';
import type { Content } from './copy-blocks';
import type { DataContext } from './doc-handle';
import { newMeta, titleOf, writeMeta } from './doc-metadata';
import {
  assertChangeable,
  authorize,
  beginCreation,
  readyServices,
  whenSaved,
} from './doc-writes';
import { errorText, parse, PluginError } from './errors';
import type { Json } from './json';
import { abortable, bounded } from './lifetime';
import { callSignal } from './read-permission';
import type { WorkspaceInfo } from './workspace';

type NewNote = z.output<typeof newMeta> & { content?: Content };
type NewDoc = {
  title?: string;
  blocks?: NewBlock[];
  tags?: string[];
  properties?: Record<string, Json>;
  favorite?: boolean;
  mode?: 'page' | 'edgeless';
  journal?: string | null;
  template?: boolean;
  signal?: AbortSignal;
};

const refusals = new Set([
  'DOC_ACTION_DENIED',
  'SPACE_ACCESS_DENIED',
  'ACCESS_DENIED',
]);

/** The number of notes and canvases in a note. */
function contentSize(doc: Y.Doc) {
  for (const block of doc.getMap<Y.Map<unknown>>('blocks').values()) {
    if (block.get('sys:flavour') === 'affine:page') {
      const children = block.get('sys:children');
      return children instanceof Y.Array ? children.length : 0;
    }
  }
  return 0;
}

export function lifecycleAPI(context: DataContext) {
  const { binding, lifetime, id: plugin } = context;

  async function setTrashed(ws: WorkspaceInfo, id: string, trashed: boolean) {
    assertChangeable(context, binding.require(ws));
    const core = await readyServices(context, ws);
    const workspace = binding.require(ws);
    const isTrashed = () =>
      workspace.docCollection.meta?.getDocMeta(id)?.trash ?? false;
    if (!workspace.docCollection.docs.has(id)) {
      throw new PluginError('not_found', `Unknown document ${id}`);
    }
    await authorize(context, ws, trashed ? 'Doc_Trash' : 'Doc_Restore', id);
    if (isTrashed() === trashed) {
      return;
    }
    const kind = trashed ? 'trashed' : 'restored';
    const release = binding.attribute([id], plugin, kind);
    try {
      // Some servers keep the list of notes themselves.
      await abortable(
        callSignal(binding, lifetime),
        bounded(async () => {
          const { signal } = lifetime;
          await (trashed ? core.moveToTrash(id) : core.restore(id));
          await core.listed(() => isTrashed() === trashed, signal);
        })
      );
    } catch (error) {
      if (error instanceof PluginError || lifetime.disposed) {
        throw error;
      }
      binding.session.throwIfAborted();
      const refused = error instanceof Error && refusals.has(error.name);
      throw new PluginError(
        refused ? 'permission_denied' : 'unavailable',
        errorText(error),
        { cause: error }
      );
    } finally {
      release();
    }
    await whenSaved(context, workspace, []);
  }

  /** Like `create`, for checked input. `content` replaces the blocks. */
  async function make(
    ws: WorkspaceInfo,
    { signal: external, blocks, title = '', mode, content, ...meta }: NewNote,
    creation = beginCreation(context, ws, external)
  ) {
    const { signal } = creation;
    const core = await readyServices(context, ws, signal);
    const trees = newBlocks(
      (blocks ?? []) as NewBlock[],
      {
        ...referencesOf(context, binding.require(ws)),
        types: context.contributions?.database,
      },
      core.newId
    );
    await creation.authorize();
    signal.throwIfAborted();
    const workspace = binding.require(ws);
    const id = core.newId();
    // Checks the tags and properties before there is a note.
    const write = writeMeta(core, id, meta);
    const keep = core.hold();
    const release = binding.attribute([id], plugin);
    try {
      // Nothing waits in here, so there is never half a note in memory.
      core.create(id, { title, mode, blocks: trees, content });
      write([]);
    } catch (error) {
      core.discard(id).catch(console.warn).finally(keep);
      throw new PluginError('unavailable', errorText(error), {
        cause: error,
      });
    } finally {
      release();
    }
    await whenSaved(context, workspace, [id], keep);
    if (!workspace.docCollection.docs.has(id)) {
      throw new PluginError('unavailable', 'The note could not be created');
    }
    return id;
  }

  return {
    make,
    create: async (ws: WorkspaceInfo, input: NewDoc = {}) =>
      make(ws, parse<NewNote>(newMeta, input)),

    async duplicate(ws: WorkspaceInfo, id: string): Promise<string> {
      const creation = beginCreation(context, ws);
      const { signal } = creation;
      const core = await readyServices(context, ws, signal);
      const source = binding.bindDocument(ws, id, lifetime);
      if (!source) {
        throw new PluginError('not_found', `Unknown document ${id}`);
      }
      const { workspace, document } = source;
      const close = core.open(id);
      try {
        await abortable(signal, source.waitForLoad(signal));
        if (!titleOf(document.spaceDoc)) {
          throw new PluginError(
            'not_downloaded',
            'This note is not on this device yet'
          );
        }
        await authorize(context, ws, 'Doc_Read', id, signal);
        await creation.authorize();
        signal.throwIfAborted();
        source.validate();
      } catch (error) {
        close();
        throw error;
      }
      const target = core.newId();
      const keep = core.hold();
      const release = binding.attribute([target], plugin);
      let copied = false;
      let failure: unknown;
      try {
        core.create(target, { title: '', blocks: [] });
        await core.duplicate(id, target);
        const copy = workspace.docCollection.docs.get(target)?.spaceDoc;
        // The app only logs a failure, and leaves what it had by then.
        copied = !!copy && contentSize(copy) === contentSize(document.spaceDoc);
      } catch (error) {
        failure = error;
      } finally {
        release();
        close();
      }
      if (!copied) {
        core.discard(target).catch(console.warn).finally(keep);
        throw new PluginError('unavailable', 'This note could not be copied', {
          cause: failure,
        });
      }
      await whenSaved(context, workspace, [target], keep);
      return target;
    },

    trash: (ws: WorkspaceInfo, id: string) => setTrashed(ws, id, true),
    restore: (ws: WorkspaceInfo, id: string) => setTrashed(ws, id, false),
  };
}
