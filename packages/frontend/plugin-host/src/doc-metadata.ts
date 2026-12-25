import * as Y from 'yjs';
import { z } from 'zod';

import type { CoreDocuments } from './core-documents';
import type { DataContext } from './doc-handle';
import {
  assertChangeable,
  authorize,
  authorizeShared,
  defineProperties,
  readyServices,
  services,
  whenSaved,
} from './doc-writes';
import { parse, PluginError } from './errors';
import type { Json } from './json';
import { abortable } from './lifetime';
import { callSignal, isDenied } from './read-permission';
import { updateText } from './text-diff';
import type { Workspace, WorkspaceInfo } from './workspace';

type Mode = 'page' | 'edgeless';
export type DocMeta = {
  id: string;
  title: string;
  createdAt?: number;
  updatedAt?: number;
  createdBy?: string;
  updatedBy?: string;
  mode: Mode;
  tags: string[];
  properties: Record<string, Json>;
  favorite: boolean;
  journal?: string;
  template: boolean;
  trashed: boolean;
  trashedAt?: number;
};
type PropertyType = 'text' | 'number' | 'checkbox' | 'date';
type Show = 'always-show' | 'always-hide' | 'hide-when-empty';
type Property = { id: string; name: string; type: PropertyType; show?: Show };

const text = z.string();
const name = text.trim().min(1).max(500);
// Dates are stored as text, so a wrong one would only show up later.
const day = text.refine(
  value =>
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    new Date(`${value}T00:00:00Z`).toJSON()?.startsWith(value),
  'Expected a date such as 2026-12-31'
);
const signal = z.custom<AbortSignal>(value => value instanceof AbortSignal);
const fields = {
  title: text.optional(),
  properties: z.record(z.unknown()).optional(),
  favorite: z.boolean().optional(),
  mode: z.enum(['page', 'edgeless']).optional(),
  journal: day.nullable().optional(),
  template: z.boolean().optional(),
};
export const newMeta = z
  .object({
    ...fields,
    tags: z.array(text).optional(),
    blocks: z.unknown(),
    signal: signal.optional(),
  })
  .strict();
export const metaPatch = z
  .object({
    ...fields,
    tags: z
      .union([
        z.array(text),
        z
          .object({
            add: z.array(text).optional(),
            remove: z.array(text).optional(),
          })
          .strict(),
      ])
      .optional(),
  })
  .strict();
export type MetaPatch = z.infer<typeof metaPatch>;
type Patch = MetaPatch;

const colors = [
  'red',
  'magenta',
  'orange',
  'yellow',
  'green',
  'teal',
  'blue',
  'purple',
  'grey',
] as const;
const newTag = z.object({ name, color: z.enum(colors).optional() }).strict();
const show = z.enum(['always-show', 'always-hide', 'hide-when-empty']);
const types = ['text', 'number', 'checkbox', 'date'] as const;
const newProperty = z
  .object({
    name,
    type: z.enum(types),
    show: show.optional(),
    key: text.regex(/^[\w-]{1,64}$/).optional(),
  })
  .strict();

const cssColor = (color: (typeof colors)[number]) =>
  `var(--affine-palette-line-${color})`;

// AFFiNE stores every value as text, and an empty one for a cleared field.
const stored: Record<PropertyType, z.ZodType<string, z.ZodTypeDef, unknown>> = {
  text,
  number: z.number().finite().transform(String),
  checkbox: z.boolean().transform(String),
  date: day,
};
function value(type: PropertyType, raw: unknown): Json | undefined {
  if (raw === undefined || raw === null || raw === '') {
    return undefined;
  }
  // Two devices can give one property different types while they are apart.
  // What fits only the type that lost is not a value of the other.
  const current = String(raw);
  if (type === 'checkbox') {
    return current === 'true' || (current === 'false' ? false : undefined);
  }
  if (type === 'number') {
    const number = Number(current);
    return Number.isFinite(number) ? number : undefined;
  }
  return stored[type].safeParse(current).data;
}

// The other rows of the app show fields that DocMeta has anyway.
export const propertiesOf = (core: CoreDocuments): Property[] =>
  core.definitions().flatMap(({ id, name, type, show }) => {
    const known = types.find(item => item === type);
    return known ? { id, name, type: known, ...(show && { show }) } : [];
  });

export function metaReader(workspace: Workspace, core: CoreDocuments) {
  const definitions = propertiesOf(core);
  const tags = new Set(core.tags().map(({ id }) => id));
  const favorites = core.favorites();
  const string = (raw: unknown) =>
    typeof raw === 'string' && raw ? raw : undefined;
  return (id: string): DocMeta | undefined => {
    const meta = workspace.docCollection.meta?.getDocMeta(id);
    if (!meta) {
      return undefined;
    }
    const row = core.properties(id);
    const properties: DocMeta['properties'] = {};
    for (const definition of definitions) {
      const current = value(definition.type, row[`custom:${definition.id}`]);
      if (current !== undefined) {
        properties[definition.id] = current;
      }
    }
    const journal = day.safeParse(row.journal);
    return {
      id,
      title: meta.title ?? '',
      createdAt: meta.createDate,
      updatedAt: meta.updatedDate,
      createdBy: string(row.createdBy),
      updatedBy: string(row.updatedBy),
      mode: row.primaryMode === 'edgeless' ? 'edgeless' : 'page',
      // Two devices can add the same tag at the same time.
      tags: [...new Set(meta.tags)].filter(tag => tags.has(tag)),
      properties,
      favorite: favorites.has(id),
      journal: journal.success ? journal.data : undefined,
      template: row.isTemplate === true || row.isTemplate === 'true',
      trashed: !!meta.trash,
      trashedAt: meta.trash ? meta.trashDate : undefined,
    };
  };
}

/** What to store for these values. Throws before anything is written. */
function checkedValues(core: CoreDocuments, { tags, properties }: Patch) {
  const known = new Set(core.tags().map(({ id }) => id));
  const added = Array.isArray(tags) ? tags : (tags?.add ?? []);
  const unknown = added.find(id => !known.has(id));
  if (unknown !== undefined) {
    throw new PluginError('not_found', `Unknown tag ${unknown}`);
  }
  const definitions = new Map(propertiesOf(core).map(item => [item.id, item]));
  return Object.fromEntries(
    Object.entries(properties ?? {}).map(([id, input]) => {
      const definition = definitions.get(id);
      if (!definition) {
        throw new PluginError('not_found', `Unknown property ${id}`);
      }
      const raw: string =
        input === null ? '' : parse(stored[definition.type], input);
      return [`custom:${id}`, raw];
    })
  );
}

/** Synchronous, so that nothing can come between. */
export function writeMeta(core: CoreDocuments, id: string, changes: Patch) {
  const { tags, favorite, mode, journal, template } = changes;
  const row: Record<string, string | boolean> = checkedValues(core, changes);
  if (mode) {
    row.primaryMode = mode;
  }
  if (journal !== undefined) {
    row.journal = journal ?? '';
  }
  if (template !== undefined) {
    row.isTemplate = template;
  }
  return (current: readonly string[]) => {
    if (tags) {
      const [added, removed] = Array.isArray(tags)
        ? [tags, current.filter(tag => !tags.includes(tag))]
        : [tags.add ?? [], tags.remove ?? []];
      const missing = [...new Set(added)].filter(tag => !current.includes(tag));
      if (missing.length || removed.length) {
        core.changeTags(id, missing, removed);
      }
    }
    if (Object.keys(row).length) {
      core.setProperties(id, row);
    }
    if (favorite !== undefined && favorite !== core.favorites().has(id)) {
      core.setFavorite(id, favorite);
    }
  };
}

function assertExpected(meta: DocMeta, expected: Partial<DocMeta>) {
  const same = (a: unknown, b: unknown) =>
    JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const sorted = (tags: string[] = []) => [...tags].sort();
  for (const [key, wanted] of Object.entries(expected)) {
    const field = key as keyof DocMeta;
    const unchanged =
      field === 'tags'
        ? same(sorted(meta.tags), sorted(expected.tags))
        : field === 'properties'
          ? Object.entries(expected.properties ?? {}).every(([id, item]) =>
              same(meta.properties[id], item)
            )
          : same(meta[field], wanted);
    if (!unchanged) {
      throw new PluginError('stale', `The ${key} of this note changed`);
    }
  }
}

/** The page block has the title. Undefined if the note is not here yet. */
export function titleOf(doc: Y.Doc) {
  if (doc.store.pendingStructs || doc.store.pendingDs) {
    return undefined;
  }
  for (const block of doc.getMap<Y.Map<unknown>>('blocks').values()) {
    if (block.get('sys:flavour') === 'affine:page') {
      const title = block.get('prop:title');
      return title instanceof Y.Text ? title : undefined;
    }
  }
  return undefined;
}

export function metadataAPI(context: DataContext) {
  const { binding, lifetime, check, id: plugin } = context;

  /** The content of a note, loaded for a change of its title. */
  async function openTitle(ws: WorkspaceInfo, id: string) {
    const bound = binding.bindDocument(ws, id, lifetime);
    if (!bound) {
      throw new PluginError('not_found', `Unknown document ${id}`);
    }
    const release = services(context, bound.workspace).open(id);
    try {
      await abortable(callSignal(binding, lifetime), bound.waitForLoad());
      if (!titleOf(bound.document.spaceDoc)) {
        throw new PluginError(
          'not_downloaded',
          'This note is not on this device yet'
        );
      }
    } catch (error) {
      release();
      throw error;
    }
    return { ...bound, release };
  }

  const docs = {
    meta(ws: WorkspaceInfo, ids?: string[]): DocMeta[] {
      check();
      const workspace = binding.require(ws);
      const core = services(context, workspace);
      binding.watchMetadata(workspace);
      const read = metaReader(workspace, core);
      const selected =
        ids ??
        [...workspace.docCollection.docs.keys()].filter(id =>
          binding.hasDocument(id)
        );
      return [...new Set(selected)]
        .filter(id => !isDenied(binding, workspace, id))
        .flatMap(id => read(id) ?? []);
    },
    async updateMeta(
      ws: WorkspaceInfo,
      id: string,
      input: Patch,
      expected?: Partial<DocMeta>
    ) {
      const changes = parse(metaPatch, input);
      assertChangeable(context, binding.require(ws));
      const core = await readyServices(context, ws);
      const { title } = changes;
      const workspace = binding.require(ws);
      const note = title === undefined ? undefined : await openTitle(ws, id);
      try {
        // Favorites belong to the account, so whoever may read a note can
        // mark it. The list of notes, with their titles and tags, is what
        // notes share.
        const { favorite, ...shared } = changes;
        await Promise.all(
          favorite !== undefined && !Object.keys(shared).length
            ? [authorize(context, ws, 'Doc_Read', id)]
            : [
                authorizeShared(context, ws),
                authorize(context, ws, 'Doc_Update', id),
              ]
        );
        note?.validate();
        if (!binding.hasDocument(id)) {
          throw new PluginError('not_found', `Unknown document ${id}`);
        }
        if (note && binding.activeDocId === id && binding.readOnly) {
          throw new PluginError('read_only', 'Read-only document');
        }
        const current = metaReader(workspace, core)(id);
        if (current && expected) {
          assertExpected(current, expected);
        }
        const write = writeMeta(core, id, changes);
        const release = binding.attribute([id], plugin);
        try {
          if (note && title !== undefined) {
            const doc = note.document.spaceDoc;
            const target = titleOf(doc);
            binding.transact(doc, plugin, () => {
              if (target) {
                updateText(target, title);
              }
            });
            core.setTitle(id, title);
          }
          write(current?.tags ?? []);
        } finally {
          release();
        }
      } finally {
        note?.release();
      }
      await whenSaved(context, workspace, [id]);
    },
  };

  /** For changes that are about the workspace and not about one note. */
  async function change<T>(
    ws: WorkspaceInfo,
    write: (core: CoreDocuments) => T,
    allow: () => Promise<void> = () => authorizeShared(context, ws)
  ): Promise<T> {
    assertChangeable(context, binding.require(ws));
    const core = await readyServices(context, ws);
    await allow();
    const workspace = binding.require(ws);
    const result = write(core);
    await whenSaved(context, workspace, []);
    return result;
  }
  function listen(
    ws: WorkspaceInfo,
    kind: string,
    subscribe: (core: CoreDocuments, changed: () => void) => () => void,
    callback: () => void
  ) {
    check();
    const workspace = binding.require(ws);
    const notify = lifetime.timed(kind, callback);
    let ready = false;
    // One edit can report several times, some before the change is complete.
    let queued = false;
    const changed = () => {
      if (!ready || queued) {
        return;
      }
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (ready && !lifetime.disposed) {
          notify();
        }
      });
    };
    const off = subscribe(services(context, workspace), changed);
    ready = true;
    const close = binding.closed.subscribe(() => subscription.dispose());
    const subscription = lifetime.add(() => {
      ready = false;
      off();
      close();
    }, kind);
    return subscription;
  }

  const tags = {
    async list(ws: WorkspaceInfo) {
      return (await readyServices(context, ws)).tags();
    },
    create: async (
      ws: WorkspaceInfo,
      input: z.input<typeof newTag>
    ): Promise<string> => {
      const { name, color } = parse(newTag, input);
      const random = colors[Math.floor(Math.random() * colors.length)];
      return change(ws, core =>
        core.createTag(name, cssColor(color ?? random))
      );
    },
    async update(
      ws: WorkspaceInfo,
      id: string,
      input: Partial<z.input<typeof newTag>>
    ) {
      const { name, color } = parse(newTag.partial().strict(), input);
      await change(ws, core => {
        if (!core.tags().some(tag => tag.id === id)) {
          throw new PluginError('not_found', `Unknown tag ${id}`);
        }
        core.updateTag(id, {
          value: name,
          color: color && cssColor(color),
        });
      });
    },
    async remove(ws: WorkspaceInfo, id: string) {
      await change(ws, core => {
        const release = binding.attribute(core.taggedDocs(id), plugin);
        try {
          core.removeTag(id);
        } finally {
          release();
        }
      });
    },
    onDidChange: (ws: WorkspaceInfo, callback: () => void) =>
      listen(
        ws,
        'event:tags',
        (core, changed) => core.onDidChangeTags(changed),
        callback
      ),
  };

  const define = <T>(ws: WorkspaceInfo, write: (core: CoreDocuments) => T) =>
    change(ws, write, () => authorize(context, ws, defineProperties));

  const properties = {
    async list(ws: WorkspaceInfo): Promise<Property[]> {
      return propertiesOf(await readyServices(context, ws));
    },
    create: async (
      ws: WorkspaceInfo,
      input: z.input<typeof newProperty>
    ): Promise<string> => {
      const { key, ...definition } = parse(newProperty, input);
      const id = key && `${plugin}/${key}`;
      const existing = (core: CoreDocuments) => {
        const known = propertiesOf(core).find(item => item.id === id);
        if (known && known.type !== definition.type) {
          throw new PluginError(
            'conflict',
            `The property ${key} has the type ${known.type}`
          );
        }
        return known?.id;
      };
      assertChangeable(context, binding.require(ws));
      // Everyone may use a property that an admin has made.
      const found = existing(await readyServices(context, ws));
      if (found) {
        return found;
      }
      return define(ws, core => {
        const known = existing(core);
        if (known) {
          return known;
        }
        // A removed property keeps its type, and the notes keep their values.
        const removed = id && core.storedType(id);
        if (removed && removed !== definition.type) {
          throw new PluginError(
            'conflict',
            `The removed property ${key} has the type ${removed}`
          );
        }
        return core.createDefinition({ ...definition, id });
      });
    },
    async update(
      ws: WorkspaceInfo,
      id: string,
      input: { name?: string; show?: Show }
    ) {
      const values = parse(
        newProperty.pick({ name: true, show: true }).partial().strict(),
        input
      );
      await define(ws, core => {
        assertProperty(core, id);
        core.updateDefinition(id, values);
      });
    },
    async remove(ws: WorkspaceInfo, id: string) {
      await define(ws, core => {
        assertProperty(core, id);
        core.removeDefinition(id);
      });
    },
    onDidChange: (ws: WorkspaceInfo, callback: () => void) =>
      listen(
        ws,
        'event:properties',
        (core, changed) => core.onDidChangeDefinitions(changed),
        callback
      ),
  };
  return { docs, tags, properties };
}

function assertProperty(core: CoreDocuments, id: string) {
  if (!propertiesOf(core).some(item => item.id === id)) {
    throw new PluginError('not_found', `Unknown property ${id}`);
  }
}
