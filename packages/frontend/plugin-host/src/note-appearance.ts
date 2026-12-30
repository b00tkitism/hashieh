import { z } from 'zod';

import {
  type AccessContext,
  type AccessSession,
  denied,
  revisionScope,
  unavailable,
} from './access-session';
import type { NativeAppearancePatch } from './core-appearance';
import type { CoreDocuments } from './core-documents';
import type { DataContext } from './doc-handle';
import { readableSubset } from './doc-visibility';
import { services, whenSaved } from './doc-writes';
import { parse, PluginError } from './errors';
import { abortable, awaitTables, bounded } from './lifetime';
import {
  readyMetadata,
  requireWorkspace,
  withMetadata,
} from './metadata-session';
import { callSignal, isDenied } from './read-permission';
import { checkId, validId } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

const color = z.enum([
  'red',
  'orange',
  'yellow',
  'green',
  'teal',
  'blue',
  'purple',
  'magenta',
  'grey',
]);
const icon = z.discriminatedUnion('type', [
  z
    .object({ type: z.literal('emoji'), unicode: z.string().min(1).max(64) })
    .strict(),
  z
    .object({
      type: z.literal('affine-icon'),
      name: z.string().min(1).max(96),
      color,
    })
    .strict(),
]);
const width = z.enum(['standard', 'fullWidth']).nullable();
const theme = z.enum(['system', 'dark', 'light']);
const ref = z.object({
  id: z.string().refine(validId),
  version: z.string().min(1).max(128),
});
const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const changes = z
  .object({
    icon: icon.nullable().optional(),
    pageWidth: width.optional(),
    whiteboardTheme: theme.optional(),
  })
  .strict()
  .refine(patch => Object.values(patch).some(value => value !== undefined));
type State = z.infer<typeof ref> & {
  icon: z.infer<typeof icon> | null | { type: 'unsupported' };
  pageWidth: z.infer<typeof width>;
  whiteboardTheme: z.infer<typeof theme>;
};
type Native = CoreDocuments['appearance'];
type Palette = Awaited<ReturnType<Native['choices']>>;
const unavailableNote = () => new PluginError('not_found', 'Note unavailable');
const stale = () =>
  new PluginError('stale', 'Read the current note appearance again');
const invalid = () =>
  new PluginError('invalid', 'Choose an icon from the native picker');

function present(
  native: Native,
  scope: string,
  id: string,
  palette: Palette,
  emojis?: Set<string>
): State {
  const current = native.current(id, scope);
  if (!current) throw unavailableNote();
  const next = width.safeParse(current.pageWidth);
  const background = theme.safeParse(current.whiteboardTheme);
  if (!next.success || !background.success) throw unavailable();
  const source = current.icon;
  let icon: State['icon'] = source ? { type: 'unsupported' } : null;
  if (source?.type === 'emoji' && emojis?.has(source.unicode)) {
    icon = { type: 'emoji', unicode: source.unicode };
  } else if (
    source?.type === 'affine-icon' &&
    palette.names.includes(source.name)
  ) {
    const color = palette.name(source.color);
    if (color) icon = { type: 'affine-icon', name: source.name, color };
  }
  return {
    id,
    version: current.version,
    pageWidth: next.data,
    whiteboardTheme: background.data,
    icon,
  };
}

function prepare(
  patch: z.infer<typeof changes>,
  state: State,
  palette: Palette,
  emojis?: Set<string>
) {
  const values: NativeAppearancePatch = {};
  if (patch.pageWidth !== undefined && patch.pageWidth !== state.pageWidth)
    values.pageWidth = patch.pageWidth;
  if (
    patch.whiteboardTheme !== undefined &&
    patch.whiteboardTheme !== state.whiteboardTheme
  )
    values.whiteboardTheme = patch.whiteboardTheme;
  const { icon } = patch;
  if (
    icon !== undefined &&
    JSON.stringify(icon) !== JSON.stringify(state.icon)
  ) {
    if (icon === null) values.icon = null;
    else if (icon.type === 'emoji') {
      if (!emojis?.has(icon.unicode)) throw invalid();
      values.icon = icon;
    } else {
      if (!palette.names.includes(icon.name)) throw invalid();
      values.icon = { ...icon, color: palette.color(icon.color) };
    }
  }
  return values;
}

export async function accessNote(
  data: DataContext,
  session: AccessSession,
  id: string,
  write: boolean,
  organization = true
) {
  await requireWorkspace(
    session,
    'Workspace_Properties_Read',
    ...(organization ? ['Workspace_Organize_Read'] : [])
  );
  const { workspace } = session;
  if (!(await readableSubset(session, [id])).has(id)) throw denied();
  if (write) {
    const verify = async () =>
      Promise.all(
        [workspace.id, id].map(async key =>
          data.binding.permission?.(workspace, 'Doc_Update', key, 'fresh')
        )
      );
    const result = session.core.local
      ? await bounded(() => abortable(session.signal, verify()))
      : await session.request(verify);
    if (result.includes(false)) throw denied();
    if (result.some(allowed => allowed !== true))
      throw new PluginError('offline', 'Reconnect to confirm note access');
  }
}

export function noteAppearanceAPI(data: DataContext, access: AccessContext) {
  const revision = revisionScope(access, 'notes.read');
  const readOrChange = (
    ws: WorkspaceInfo,
    id: string,
    signal: AbortSignal | undefined,
    edit?: { version: string; patch: z.infer<typeof changes> }
  ) => {
    checkId(ws, id);
    return withMetadata(
      data,
      access,
      ws,
      edit ? 'workspace.write' : undefined,
      signal,
      async (session, docs, validate) => {
        const { workspace } = session;
        const native = docs.appearance;
        const scope = revision(session);
        const table = native.iconTable();
        const check = () => {
          validate();
          if (isDenied(data.binding, workspace, id)) throw denied();
          if (!data.binding.hasDocument(id)) throw unavailableNote();
          if (edit) {
            if (
              !data.binding.canWriteWorkspace ||
              data.binding.access?.known(workspace, id).write === 'denied'
            )
              throw denied();
            if (data.binding.activeDocId === id && data.binding.readOnly)
              throw new PluginError('read_only', 'This note is read-only');
          }
        };
        await awaitTables(session.signal, pending =>
          workspace.engine.doc.waitForDocLoaded(table, pending)
        );
        await readyMetadata(session, docs, 5000, [table]);
        await accessNote(data, session, id, false);
        check();
        const current = native.current(id, scope);
        if (!current) throw unavailableNote();
        if (edit && edit.version !== current.version) throw stale();
        const [palette, emojis] = await bounded(() =>
          abortable(
            session.signal,
            Promise.all([
              native.choices(),
              current.icon?.type === 'emoji' ||
              edit?.patch.icon?.type === 'emoji'
                ? native.emojiSet()
                : undefined,
            ])
          )
        );
        await accessNote(data, session, id, !!edit);
        await readyMetadata(session, docs, 0, [table]);
        check();
        const state = present(native, scope, id, palette, emojis);
        if (current.version !== state.version) throw stale();
        if (!edit) return state;
        const patch = prepare(edit.patch, state, palette, emojis);
        if (!Object.keys(patch).length) return state;
        const release = data.binding.attribute([id], data.id);
        try {
          native.write(id, patch);
        } catch {
          throw unavailable();
        } finally {
          release();
        }
        const saved = present(native, scope, id, palette, emojis);
        await whenSaved(data, workspace, [table]);
        validate();
        await accessNote(data, session, id, false);
        check();
        if (native.current(id, scope)?.version !== saved.version) throw stale();
        return saved;
      }
    );
  };
  return {
    async icons() {
      data.check('notes.read');
      const { workspace } = data.binding;
      if (!workspace || workspace.openOptions?.isSharedMode)
        throw unavailable();
      const palette = await bounded(() =>
        abortable(
          callSignal(data.binding, data.lifetime),
          services(data, workspace).appearance.choices()
        )
      );
      data.check('notes.read');
      return { names: [...palette.names], colors: [...palette.colors] };
    },
    async get(
      ws: WorkspaceInfo,
      id: string,
      input: z.infer<typeof options> = {}
    ) {
      return readOrChange(ws, id, parse(options, input).signal);
    },
    async update(
      ws: WorkspaceInfo,
      expected: z.infer<typeof ref>,
      patch: z.infer<typeof changes>,
      input: z.infer<typeof options> = {}
    ) {
      const { id, version } = parse(ref, expected);
      return readOrChange(ws, id, parse(options, input).signal, {
        version,
        patch: parse(changes, patch),
      });
    },
  };
}
