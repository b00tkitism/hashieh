import { generateFractionalIndexingKeyBetween } from '@toeverything/infra';
import { z } from 'zod';

import {
  choices,
  hasChoices,
  isTypedProperty,
  type PropertyChoice,
  propertyLabel,
  typedProperties,
  type TypedProperty,
} from '../../core/src/modules/workspace-property/typed';
import { type AccessContext, denied, unavailable } from './access-session';
import type { CoreDocuments } from './core-documents';
import type { DataContext } from './doc-handle';
import { authorize, defineProperties, whenSaved } from './doc-writes';
import { parse, PluginError } from './errors';
import { awaitTables } from './lifetime';
import {
  readyMetadata,
  requireWorkspace,
  withMetadata,
} from './metadata-session';
import type { WorkspaceInfo } from './workspace';

const ref = z.object({
  id: z.string().min(1).max(512),
  version: z.string().min(1).max(128),
});
const signal = z.instanceof(AbortSignal).optional();
const options = z
  .object({
    limit: z.number().int().min(1).max(100).optional(),
    after: ref.optional(),
    signal,
  })
  .strict();
const typed = z
  .object({
    key: z.string().regex(/^[\w-]{1,64}$/),
    name: propertyLabel,
    type: z.enum(typedProperties),
    options: choices.optional(),
    show: z.enum(['always-show', 'always-hide', 'hide-when-empty']).optional(),
    signal,
  })
  .strict()
  .refine(item => hasChoices(item.type) === (item.options !== undefined));
const rename = z
  .object({
    name: propertyLabel.optional(),
    options: choices.optional(),
    signal,
  })
  .strict()
  .refine(item => item.name !== undefined || item.options !== undefined);
const edit = z
  .object({
    show: z.enum(['always-show', 'always-hide', 'hide-when-empty']).optional(),
    before: ref.optional(),
    after: ref.optional(),
    signal,
  })
  .strict()
  .refine(v => !!(v.show || v.before || v.after) && !(v.before && v.after));
type Ref = z.infer<typeof ref>;
type TypedRef<K extends TypedProperty> = Ref & { type: K };
type Definition<K extends TypedProperty> = Omit<
  z.input<typeof typed>,
  'type' | 'options'
> & {
  type: K;
  options?: readonly PropertyChoice[];
};
type FieldsPatch = Omit<z.input<typeof rename>, 'options'> & {
  options?: readonly PropertyChoice[];
};
const typedRef = ref.extend({ type: z.enum(typedProperties) });
type Rows = ReturnType<Awaited<ReturnType<CoreDocuments['propertyLayout']>>>;

function current(rows: Rows, ref: Ref) {
  const at = rows.findIndex(({ field }) => field.id === ref.id);
  if (at < 0 || rows[at].field.version !== ref.version)
    throw new PluginError(
      'stale',
      'Read the current property layout and try again'
    );
  return at;
}

function position(rows: Rows, field: Ref, anchor: Ref, before: boolean) {
  if (field.id === anchor.id)
    throw new PluginError('invalid', 'Select a different neighbor');
  const siblings = rows.filter(row => row.field.id !== field.id);
  const at = current(siblings, anchor) + (before ? 0 : 1);
  const left = siblings[at - 1]?.index || null;
  const right = siblings[at]?.index ?? null;
  if (right === '')
    throw new PluginError('conflict', 'Move the neighboring field first');
  try {
    return generateFractionalIndexingKeyBetween(left, right);
  } catch {
    throw new PluginError('conflict', 'Reorder the tied fields first');
  }
}

export function propertyLayout(data: DataContext, access: AccessContext) {
  function run<T>(
    ws: WorkspaceInfo,
    write: boolean,
    signal: AbortSignal | undefined,
    apply: (docs: CoreDocuments, read: () => Rows) => T
  ) {
    return withMetadata(
      data,
      access,
      ws,
      write ? 'workspace.write' : undefined,
      signal,
      async (session, docs, validate) => {
        let read: (() => Rows) | undefined;
        await awaitTables(session.signal, async () => {
          read = await docs.propertyLayout();
        });
        if (!read) throw unavailable();
        if (session.core.local && write)
          await authorize(
            data,
            ws,
            defineProperties,
            undefined,
            session.signal
          );
        await requireWorkspace(
          session,
          'Workspace_Properties_Read',
          ...(write ? [defineProperties] : [])
        );
        await readyMetadata(session, docs, 0);
        validate();
        if (write && !data.binding.canWriteWorkspace) throw denied();
        const result = apply(docs, read);
        if (write) {
          await whenSaved(data, session.workspace, []);
          validate();
        }
        return result;
      }
    );
  }
  return {
    async layout(ws: WorkspaceInfo, input: z.infer<typeof options> = {}) {
      const { after, limit = 50, signal } = parse(options, input);
      return run(ws, false, signal, (_docs, read) => {
        const rows = read();
        const from = after ? current(rows, after) + 1 : 0;
        const items = rows.slice(from, from + limit).map(row => row.field);
        const last = items.at(-1);
        return last && from + limit < rows.length
          ? { items, nextAfter: { id: last.id, version: last.version } }
          : { items };
      });
    },
    /** Keys identify fields even if another device edits the display name. */
    async defineTyped<K extends TypedProperty>(
      ws: WorkspaceInfo,
      input: Definition<K>
    ) {
      const { key, signal, options, ...initial } = parse(typed, input);
      const id = data.id + '/' + key;
      const type = initial.type as K;
      return run(ws, true, signal, (docs, read) => {
        const find = () => read().find(({ field }) => field.id === id)?.field;
        const prior = find();
        if (prior) {
          if (
            prior.type !== initial.type ||
            JSON.stringify(prior.options?.map(o => o.id)) !==
              JSON.stringify(options?.map(o => o.id))
          )
            throw new PluginError(
              'conflict',
              'The key belongs to a different property definition'
            );
          return { ...prior, type };
        }
        // A tombstone may still have undisplayed values on other notes.
        if (docs.storedType(id))
          throw new PluginError('conflict', 'Choose a different property key');
        docs.createDefinition({
          id,
          ...initial,
          ...(options && { additionalData: { options } }),
        });
        const saved = find();
        if (!saved || saved.type !== type) throw unavailable();
        return { ...saved, type };
      });
    },
    async renameTyped<K extends TypedProperty>(
      ws: WorkspaceInfo,
      item: TypedRef<K>,
      input: FieldsPatch
    ) {
      const field = parse(typedRef, item);
      const type = field.type as K;
      const { name, options = [], signal } = parse(rename, input);
      return run(ws, true, signal, (docs, read) => {
        const rows = read();
        const prior = rows[current(rows, field)].field;
        if (
          !isTypedProperty(prior.type) ||
          prior.type !== type ||
          options.some(change => !prior.options?.some(o => o.id === change.id))
        )
          throw new PluginError(
            'invalid',
            'Select a current field and its existing option IDs'
          );
        const changes = options.filter(
          change =>
            prior.options?.find(o => o.id === change.id)?.name !== change.name
        );
        if (!changes.length && (name === undefined || name === prior.name))
          return { ...prior, type };
        docs.renameTypedField(
          prior.id,
          name === prior.name ? undefined : name,
          changes
        );
        const saved = read().find(({ field: f }) => f.id === prior.id)?.field;
        if (!saved || saved.type !== type) throw unavailable();
        return { ...saved, type };
      });
    },
    async arrange(ws: WorkspaceInfo, item: Ref, input: z.infer<typeof edit>) {
      const field = parse(ref, item);
      const { show, before, after, signal } = parse(edit, input);
      return run(ws, true, signal, (docs, read) => {
        const rows = read();
        const prior = rows[current(rows, field)].field;
        if (prior.type === 'unknown') throw unavailable();
        const anchor = before ?? after;
        const patch = {
          ...(show && show !== prior.show ? { show } : {}),
          ...(anchor ? { index: position(rows, field, anchor, !!before) } : {}),
        };
        if (!Object.keys(patch).length) return prior;
        docs.arrangeField(field.id, patch);
        const result = read().find(({ field: f }) => f.id === field.id);
        if (!result) throw unavailable();
        return result.field;
      });
    },
  };
}
