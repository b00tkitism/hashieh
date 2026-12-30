import { z } from 'zod';

import {
  asTypedValue,
  readTypedValue,
  typedProperties,
  type TypedProperty,
  type TypedValue,
  typedValues,
} from '../../core/src/modules/workspace-property/typed';
import {
  type AccessContext,
  denied,
  revisionScope,
  unavailable,
} from './access-session';
import type { DataContext } from './doc-handle';
import { whenSaved } from './doc-writes';
import { parse, PluginError } from './errors';
import { awaitTables } from './lifetime';
import {
  readyMetadata,
  requireWorkspace,
  withMetadata,
} from './metadata-session';
import { accessNote } from './note-appearance';
import { available } from './page-actions-access';
import { watchPropertyPeople } from './property-people';
import { checkId } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

const fieldRef = z.object({
  id: z.string().min(1).max(512),
  type: z.enum(typedProperties),
  version: z.string().min(1).max(128),
});
const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const edit = options.extend({
  expected: z.string().min(1).max(128),
  value: z.unknown(),
});
const stale = () =>
  new PluginError('stale', 'Read the current note property again');
const invalid = () =>
  new PluginError('invalid', 'Expected a value for this note property');
type Ref = z.infer<typeof fieldRef>;
type Target<K extends TypedProperty> = Ref & { type: K };
type NativeValues = {
  [Key in TypedProperty]: z.infer<(typeof typedValues)[Key]>;
};
type Result<K extends TypedProperty> = {
  type: K;
  version: string;
  missing: boolean;
  value: NativeValues[K] | null;
};

export function typedPropertiesAPI(data: DataContext, access: AccessContext) {
  // Bound memory independently of the size of a workspace. A token identifies
  // a note, one specific field and its current native register (including an
  // edit followed by a revert), never unrelated values on the same note.
  const versions = new Map<string, { snapshot: string; token: string }>();
  const revision = revisionScope(access, 'notes.read', () => versions.clear());
  const members = revisionScope(access, 'members.read');
  const use = (
    ws: WorkspaceInfo,
    id: string,
    field: Ref,
    signal?: AbortSignal,
    change?: { expected: string; value: TypedValue | null }
  ) => {
    checkId(ws, id);
    const person = field.type === 'person';
    return withMetadata(
      data,
      access,
      ws,
      [
        ...(person ? ['members.read' as const] : []),
        ...(change ? ['workspace.write' as const] : []),
      ],
      signal,
      async (session, docs, validate) => {
        const { workspace } = session;
        const scope = revision(session) + (person ? members(session) : '');
        const key = JSON.stringify([id, field.id]);
        if (person && session.core.local) throw unavailable();
        const guard = person ? await watchPropertyPeople(session) : undefined;
        try {
          const authorize = async (write: boolean) => {
            if (person) await requireWorkspace(session, 'Workspace_Users_Read');
            await accessNote(data, session, id, write, false);
            await readyMetadata(session, docs, 0);
          };
          const check = () => {
            validate();
            guard?.check();
            if (!available(access, id)) throw denied();
            if (change) {
              if (
                !data.binding.canWriteWorkspace ||
                data.binding.access?.known(workspace, id).write === 'denied'
              )
                throw denied();
              if (data.binding.activeDocId === id && data.binding.readOnly)
                throw new PluginError('read_only', 'This note is read-only');
            }
          };
          let layout:
            | Awaited<ReturnType<typeof docs.propertyLayout>>
            | undefined;
          await awaitTables(session.signal, async () => {
            layout = await docs.propertyLayout();
          });
          const read = () => {
            check();
            const definition = layout?.().find(
              ({ field: item }) => item.id === field.id
            )?.field;
            if (
              !definition ||
              definition.type !== field.type ||
              definition.version !== field.version
            )
              throw stale();
            const options = definition.options ?? [];
            const { raw, clock, deleted } = docs.typedCell(id, field.id);
            const value =
              raw == null || raw === ''
                ? null
                : readTypedValue(field.type, raw, options);
            if (value === undefined)
              throw new PluginError(
                'conflict',
                'Repair the incompatible value in the note'
              );
            const snapshot = JSON.stringify([
              scope,
              field.version,
              clock,
              deleted,
              value,
            ]);
            let version = versions.get(key);
            if (version?.snapshot !== snapshot) {
              if (versions.size >= 1024) {
                const oldest = versions.keys().next();
                if (!oldest.done) versions.delete(oldest.value);
              }
              version = { snapshot, token: crypto.randomUUID() };
              versions.set(key, version);
            }
            return { value, options, version: version.token };
          };
          await authorize(!!change);
          const before = read();
          if (change && change.expected !== before.version) throw stale();
          const target = change ? change.value : before.value;
          const value =
            target === null
              ? null
              : asTypedValue(field.type, target, before.options);
          if (value === undefined) throw invalid();
          let missing = false;
          if (value && 'personId' in value) {
            if (!guard) throw denied();
            missing = !(await guard.verify([value.personId]));
            if (missing && change)
              throw new PluginError(
                'not_found',
                'Select a current workspace member'
              );
            await authorize(!!change);
            if (!missing && !(await guard.verify([value.personId])))
              throw stale();
            if (read().version !== before.version) throw stale();
          }
          if (
            !change ||
            JSON.stringify(before.value) === JSON.stringify(value)
          ) {
            return {
              type: field.type,
              version: before.version,
              value: missing ? null : before.value,
              missing,
            };
          }
          const release = data.binding.attribute([id], data.id);
          try {
            docs.setProperties(id, {
              ['custom:' + field.id]:
                value === null ? '' : JSON.stringify(value),
            });
          } finally {
            release();
          }
          const saved = read();
          if (JSON.stringify(saved.value) !== JSON.stringify(value))
            throw stale();
          await whenSaved(data, workspace, [id]);
          // Our own metadata update may still be reaching the cloud.
          await readyMetadata(session, docs, 5000);
          validate();
          await authorize(false);
          if (
            value &&
            'personId' in value &&
            !(await guard?.verify([value.personId]))
          )
            throw stale();
          if (read().version !== saved.version) throw stale();
          return {
            type: field.type,
            version: saved.version,
            value: saved.value,
            missing: false,
          };
        } finally {
          guard?.dispose();
        }
      }
    );
  };
  return {
    async readTyped<K extends TypedProperty>(
      ws: WorkspaceInfo,
      id: string,
      field: Target<K>,
      input: z.input<typeof options> = {}
    ) {
      return use(
        ws,
        id,
        parse(fieldRef, field),
        parse(options, input).signal
      ) as Promise<Result<K>>;
    },
    async writeTyped<K extends TypedProperty>(
      ws: WorkspaceInfo,
      id: string,
      field: Target<K>,
      input: { expected: string; value: unknown; signal?: AbortSignal }
    ) {
      const target = parse(fieldRef, field);
      const { signal, expected, value } = parse(edit, input);
      if (value === null)
        return use(ws, id, target, signal, { expected, value }) as Promise<
          Result<K>
        >;
      // Copy validated data before awaiting any permissions or membership.
      if (
        target.type === 'multiSelect' &&
        Array.isArray((value as { optionIds?: unknown })?.optionIds) &&
        (value as { optionIds: unknown[] }).optionIds.length > 64
      )
        throw invalid();
      const checked = typedValues[target.type].safeParse(value);
      if (!checked.success) throw invalid();
      return use(ws, id, target, signal, {
        expected,
        value: checked.data,
      }) as Promise<Result<K>>;
    },
  };
}
