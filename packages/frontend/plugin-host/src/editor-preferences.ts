import { z } from 'zod';

import {
  type AccessContext,
  openAccess,
  revisionScope,
  unavailable,
} from './access-session';
import { type ConfirmChange, confirmedChange, stale } from './confirmed-change';
import type { Preferences } from './core-editor-preferences';
import type { DataContext } from './doc-handle';
import { services } from './doc-writes';
import { parse, PluginError } from './errors';
import { requireWorkspace } from './metadata-session';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const version = z.object({ version: z.string().min(1).max(128) });
const toggle = <K extends keyof Preferences>(key: K) =>
  z
    .object({
      setting: z.literal(key),
      value: z.boolean(),
    })
    .strict();
const input = z.discriminatedUnion('setting', [
  toggle('displayAddIconOption'),
  toggle('displayDocInfo'),
  toggle('displayBiDirectionalLink'),
  toggle('codeBlockLineNumbers'),
  toggle('fullWidthLayout'),
  z
    .object({
      setting: z.literal('fontFamily'),
      value: z.enum(['Sans', 'Serif', 'Mono']),
    })
    .strict(),
  z
    .object({
      setting: z.literal('fontSize'),
      value: z.number().int().min(12).max(24),
    })
    .strict(),
  z
    .object({
      setting: z.literal('edgelessDefaultTheme'),
      value: z.enum(['auto', 'specified', 'light', 'dark']),
    })
    .strict(),
]);
type Snapshot = Preferences & { scope: 'account' | 'device'; version: string };

export function editorPreferencesAPI(
  data: DataContext,
  access: AccessContext,
  confirm?: ConfirmChange
) {
  const revision = revisionScope(access, 'appearance.read');
  async function run(
    ws: WorkspaceInfo,
    signal?: AbortSignal,
    edit?: { expected: string; change: z.infer<typeof input> }
  ): Promise<Snapshot | 'cancelled'> {
    const end = new AbortController();
    const session = openAccess(
      access,
      ws,
      edit ? ['appearance.read', 'appearance.manage'] : ['appearance.read'],
      signal ? AbortSignal.any([signal, end.signal]) : end.signal,
      true
    );
    let release: (() => void) | undefined;
    try {
      await requireWorkspace(session);
      const native = services(data, session.workspace).editorPreferences();
      release = native.watch(() =>
        end.abort(new PluginError('closed', 'Editor profile changed'))
      );
      const current = () => native.current(revision(session));
      const ready = async () => {
        session.validate();
        await native.ready(session.signal);
        await requireWorkspace(session);
        await native.verify(session.signal);
        return current();
      };
      if (!edit) return await ready();
      const {
        expected,
        change: { setting, value },
      } = edit;
      const check = (state: Snapshot) => {
        if (state.version !== expected) throw stale();
        return state;
      };
      return await confirmedChange(access, session, confirm, async () => {
        const before = check(await ready());
        return {
          proposal: {
            kind: 'editor-preference',
            setting,
            before: before[setting],
            after: value,
            scope: before.scope,
            profile: native.profile,
          },
          authorize: async () => {
            check(await ready());
          },
          commit: async () => {
            const latest = check(current());
            if (latest[setting] === value) return latest;
            await native.write(setting, value);
            const saved = await ready();
            if (saved[setting] !== value) throw stale();
            return saved;
          },
        };
      });
    } catch (error) {
      session.validate();
      if (error instanceof PluginError) throw error;
      throw unavailable();
    } finally {
      release?.();
      session.dispose();
    }
  }
  return {
    async preferences(ws: WorkspaceInfo, opts: z.infer<typeof options> = {}) {
      const current = await run(ws, parse(options, opts).signal);
      if (current === 'cancelled') throw unavailable();
      return current;
    },
    async requestPreference(
      ws: WorkspaceInfo,
      ref: z.infer<typeof version>,
      change: z.infer<typeof input>,
      opts: z.infer<typeof options> = {}
    ) {
      return run(ws, parse(options, opts).signal, {
        expected: parse(version, ref).version,
        change: parse(input, change),
      });
    },
  };
}
