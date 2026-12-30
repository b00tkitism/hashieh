import { generateFractionalIndexingKeyBetween } from '@toeverything/infra';
import { z } from 'zod';

import type { AccessContext } from './access-session';
import type { FolderRow } from './core-organisation';
import type { DataContext } from './doc-handle';
import { editOrganisation } from './edit-organisation';
import { parse, PluginError } from './errors';
import {
  changeOrganisation,
  type CoreOrganisation,
  readyOrganisation,
  visible,
  watchValue,
} from './organisation-shared';
import type { Workspace, WorkspaceInfo } from './workspace';

export type FolderEntry = Folder | FolderLink;
export type Folder = {
  id: string;
  kind: 'folder';
  name: string;
  entries: FolderEntry[];
};
export type FolderLink = {
  id: string;
  kind: 'doc' | 'tag' | 'collection';
  targetId: string;
};
type Position = { before?: string; after?: string };
const key = z
  .string()
  .min(1)
  .max(512)
  .refine(value => !value.includes('\0'));
const destination = z
  .object({ kind: z.enum(['tag', 'collection', 'doc']), targetId: key })
  .strict();
const savedLink = destination.extend({ id: key });
const cancel = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const linkPosition = cancel
  .extend({ before: key.optional(), after: key.optional() })
  .refine(value => !value.before || !value.after);

const byIndex = (a: FolderRow, b: FolderRow) =>
  a.index < b.index
    ? -1
    : a.index > b.index
      ? 1
      : a.id < b.id
        ? -1
        : a.id > b.id
          ? 1
          : 0;

function checkName(name: unknown) {
  const text = typeof name === 'string' ? name.trim() : '';
  if (!text || text.length > 500) {
    throw new PluginError('invalid', 'A folder needs a name of 1 to 500 signs');
  }
  return text;
}

export function foldersAPI(context: DataContext, access: AccessContext) {
  /** Whether a link leads to something that this account can see. */
  function targets(core: CoreOrganisation, workspace: Workspace) {
    const tags = workspace.docCollection.meta as
      | { properties?: { tags?: { options?: { id: string }[] } } }
      | undefined;
    const known = {
      tag: new Set(tags?.properties?.tags?.options?.map(({ id }) => id)),
      collection: new Set(core.collections.list().map(({ id }) => id)),
    };
    return ({ type, data }: Pick<FolderRow, 'type' | 'data'>) =>
      type === 'doc'
        ? visible(context, workspace, data)
        : (type === 'tag' || type === 'collection') && known[type].has(data);
  }

  // Built from the top, so that a loop made on two devices at once, or a
  // folder without its parent, ends nowhere instead of going on for ever.
  function tree(core: CoreOrganisation, workspace: Workspace): Folder[] {
    const leadsSomewhere = targets(core, workspace);
    const children = new Map<string | null, FolderRow[]>();
    for (const row of core.folders.rows()) {
      const parent = row.parentId || null;
      children.set(parent, [...(children.get(parent) ?? []), row]);
    }
    const folder = (row: FolderRow): Folder => ({
      id: row.id,
      kind: 'folder',
      name: row.data,
      entries: (children.get(row.id) ?? [])
        .sort(byIndex)
        .flatMap((child): FolderEntry[] =>
          child.type === 'folder'
            ? [folder(child)]
            : leadsSomewhere(child)
              ? [
                  {
                    id: child.id,
                    kind: child.type as FolderLink['kind'],
                    targetId: child.data,
                  },
                ]
              : []
        ),
    });
    return (children.get(null) ?? [])
      .filter(row => row.type === 'folder')
      .sort(byIndex)
      .map(folder);
  }

  const find = (rows: FolderRow[], id: string, folder = false) => {
    const row = rows.find(row => row.id === id);
    if (!row || (folder && row.type !== 'folder')) {
      throw new PluginError(
        'not_found',
        `Unknown ${folder ? 'folder' : 'entry'} ${id}`
      );
    }
    return row;
  };

  /** Where an entry goes among the other entries of a folder. */
  function indexAt(
    rows: FolderRow[],
    parentId: string | null,
    { before, after }: Position,
    moved?: string
  ) {
    if (before !== undefined && after !== undefined) {
      throw new PluginError('invalid', 'Give before or after, not both');
    }
    const siblings = rows
      .filter(row => (row.parentId || null) === parentId && row.id !== moved)
      .sort(byIndex);
    const target = before ?? after;
    let position = siblings.length;
    if (target !== undefined) {
      position = siblings.findIndex(row => row.id === target);
      if (position < 0) {
        throw new PluginError('not_found', `Unknown neighbour ${target}`);
      }
      position += after !== undefined ? 1 : 0;
    }
    const previous = siblings[position - 1]?.index || null;
    const next = siblings[position]?.index || null;
    // Never silently move a link beyond its chosen neighbor if the
    // adjacent entries have the same ordering key.
    if (previous !== null && next !== null && previous >= next)
      throw new PluginError('conflict', 'Reorder the tied entries first');
    return generateFractionalIndexingKeyBetween(previous, next);
  }

  const change = <T>(
    ws: WorkspaceInfo,
    write: (
      rows: FolderRow[],
      core: CoreOrganisation,
      workspace: Workspace
    ) => T
  ) =>
    changeOrganisation(context, ws, (core, workspace) =>
      write(core.folders.rows(), core, workspace)
    );

  return {
    async tree(ws: WorkspaceInfo): Promise<Folder[]> {
      const { core, workspace } = await readyOrganisation(context, ws);
      return tree(core, workspace);
    },
    async create(
      ws: WorkspaceInfo,
      {
        name,
        parentId = null,
        ...position
      }: { name: string; parentId?: string | null } & Position
    ): Promise<string> {
      const text = checkName(name);
      return change(ws, (rows, core) => {
        if (parentId !== null) {
          find(rows, parentId, true);
        }
        return core.folders.createFolder(
          parentId,
          text,
          indexAt(rows, parentId, position)
        );
      });
    },
    async rename(ws: WorkspaceInfo, folderId: string, name: string) {
      const text = checkName(name);
      await change(ws, (rows, core) => {
        find(rows, folderId, true);
        core.folders.rename(folderId, text);
      });
    },
    async move(
      ws: WorkspaceInfo,
      entryId: string,
      { parentId, ...position }: { parentId?: string | null } & Position
    ) {
      await change(ws, (rows, core) => {
        const row = find(rows, entryId);
        const parent =
          parentId === undefined ? row.parentId || null : parentId || null;
        if (parent === null) {
          if (row.type !== 'folder') {
            throw new PluginError('invalid', 'Only folders can be at the top');
          }
        } else {
          let above: FolderRow | undefined = find(rows, parent, true);
          const seen = new Set<string>();
          while (above && !seen.has(above.id)) {
            if (above.id === entryId) {
              throw new PluginError(
                'invalid',
                'A folder cannot be moved into itself'
              );
            }
            seen.add(above.id);
            const next: string | null | undefined = above.parentId;
            above = rows.find(row => row.id === next);
          }
        }
        core.folders.move(
          entryId,
          parent,
          indexAt(rows, parent, position, entryId)
        );
      });
    },
    async addLink(
      ws: WorkspaceInfo,
      folderId: string,
      target: Omit<FolderLink, 'id'>,
      options: Position & { signal?: AbortSignal } = {}
    ): Promise<string> {
      const parent = parse(key, folderId);
      const { kind, targetId } = parse(destination, target);
      const { signal, ...position } = parse(linkPosition, options);
      return editOrganisation(
        context,
        access,
        ws,
        (core, workspace) => {
          const rows = core.folders.rows();
          find(rows, parent, true);
          if (!targets(core, workspace)({ type: kind, data: targetId })) {
            throw new PluginError(
              'not_found',
              'The link target is unavailable'
            );
          }
          const existing = rows.find(
            row =>
              row.parentId === parent &&
              row.type === kind &&
              row.data === targetId
          );
          if (existing) return existing.id;
          return core.folders.addLink(
            parent,
            kind,
            targetId,
            indexAt(rows, parent, position)
          );
        },
        { signal, readDoc: kind === 'doc' ? targetId : undefined }
      );
    },
    async removeLink(
      ws: WorkspaceInfo,
      folderId: string,
      link: FolderLink,
      options: { signal?: AbortSignal } = {}
    ): Promise<'removed' | 'absent'> {
      const parent = parse(key, folderId);
      const { kind, targetId, id } = parse(savedLink, link);
      const { signal } = parse(cancel, options);
      return editOrganisation(
        context,
        access,
        ws,
        core => {
          const current = core.folders.rows().find(row => row.id === id);
          if (!current) return 'absent';
          if (
            current.type !== kind ||
            current.data !== targetId ||
            current.parentId !== parent
          )
            throw new PluginError('stale', 'The folder entry changed or moved');
          core.folders.removeLink(id);
          return 'removed';
        },
        { signal }
      );
    },
    async addDoc(
      ws: WorkspaceInfo,
      folderId: string,
      docId: string,
      position: Position = {}
    ): Promise<string> {
      return change(ws, (rows, core, workspace) => {
        find(rows, folderId, true);
        if (!visible(context, workspace, docId)) {
          throw new PluginError('not_found', `Unknown document ${docId}`);
        }
        const present = rows.find(
          row =>
            row.parentId === folderId &&
            row.type === 'doc' &&
            row.data === docId
        );
        if (present) {
          return present.id;
        }
        return core.folders.addLink(
          folderId,
          'doc',
          docId,
          indexAt(rows, folderId, position)
        );
      });
    },
    async removeDoc(ws: WorkspaceInfo, folderId: string, docId: string) {
      await change(ws, (rows, core) => {
        find(rows, folderId, true);
        for (const row of rows) {
          if (
            row.parentId === folderId &&
            row.type === 'doc' &&
            row.data === docId
          ) {
            core.folders.removeLink(row.id);
          }
        }
      });
    },
    async remove(
      ws: WorkspaceInfo,
      entryId: string,
      { recursive = false }: { recursive?: boolean } = {}
    ) {
      await change(ws, (rows, core, workspace) => {
        if (find(rows, entryId).type !== 'folder') {
          core.folders.removeLink(entryId);
          return;
        }
        const leadsSomewhere = targets(core, workspace);
        const holds = rows.some(
          row =>
            row.parentId === entryId &&
            (row.type === 'folder' || leadsSomewhere(row))
        );
        if (holds && !recursive) {
          throw new PluginError(
            'conflict',
            'The folder is not empty. Pass recursive to remove it anyway'
          );
        }
        core.folders.removeFolder(entryId);
      });
    },
    onDidChange(ws: WorkspaceInfo, callback: () => void) {
      return watchValue(
        context,
        ws,
        'event:folders',
        (core, changed) => core.watch(changed),
        tree,
        () => callback()
      );
    },
  };
}
