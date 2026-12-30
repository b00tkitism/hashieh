import { firstValueFrom, fromEvent, takeUntil } from 'rxjs';

import {
  DefaultServerService,
  WorkspaceServerService,
} from '../../core/src/modules/cloud';
import {
  EditorSettingSchema,
  EditorSettingService,
} from '../../core/src/modules/editor-setting';
import type { Workspace } from '../../core/src/modules/workspace';
import { denied, unavailable } from './access-session';
import { PluginError } from './errors';
import { awaitTables, bounded } from './lifetime';

const fields = [
  'fontFamily',
  'fontSize',
  'displayAddIconOption',
  'displayDocInfo',
  'fullWidthLayout',
  'displayBiDirectionalLink',
  'codeBlockLineNumbers',
  'edgelessDefaultTheme',
] as const;
type Key = (typeof fields)[number];
export type Preferences = Pick<EditorSettingSchema, Key>;
const busy = () =>
  new PluginError('busy', 'Wait for the editor preferences to finish syncing');

/** The editor is global. Its active database can differ from the workspace
 * database, especially on clients connected to multiple servers. */
export function coreEditorPreferences({ scope, flavour }: Workspace) {
  let prior:
    | {
        settings: object;
        target: object;
        deviceVersion?: number;
        version: string;
      }
    | undefined;
  return function open() {
    const editor = scope.get(EditorSettingService).editorSetting;
    const { provider } = editor;
    if (!provider.storage || !provider.get) throw unavailable();
    const { server, db, device } = provider.storage;
    let deviceVersion: number | undefined;
    if (!db && BUILD_CONFIG.isElectron && !device) throw unavailable();
    const account = server.account$.value;
    const profile = account ? { id: account.id, name: account.label } : null;
    const target = db ?? provider;
    const check = () => {
      const storage = provider.storage;
      const user = server.account$.value;
      if (
        storage?.server !== server ||
        storage.db !== db ||
        user?.id !== profile?.id ||
        user?.label !== profile?.name
      )
        throw new PluginError('closed', 'Editor profile changed');
      if (!db) {
        if (user) throw denied();
        return;
      }
      const active =
        flavour === 'local'
          ? scope.get(DefaultServerService).server
          : scope.get(WorkspaceServerService).server;
      if (!user?.id || db.props.userId !== user.id || active !== server)
        throw denied();
    };
    check();
    const table = db?.editorSetting;
    const key = table?.props.storageDocId;
    const requireOnline = () => {
      if (table && globalThis.navigator?.onLine === false)
        throw new PluginError(
          'offline',
          'Reconnect to check editor preferences'
        );
    };
    return {
      profile,
      watch(end: () => void) {
        const sub = server.account$.subscribe(user => {
          if (user?.id !== profile?.id) end();
        });
        return () => sub.unsubscribe();
      },
      async ready(signal: AbortSignal) {
        check();
        if (!table || !key) return;
        requireOnline();
        await awaitTables(signal, async pending => {
          const doc = table.docFrontend;
          await doc.waitForDocLoaded(key, pending);
          await doc.waitForSynced(key, pending, { delivered: true });
        });
        check();
      },
      // Always start a fresh worker subscription after workspace authorization.
      // A cached localState alone cannot tell us whether sync access ended.
      async verify(signal: AbortSignal) {
        check();
        if (device) {
          await awaitTables(signal, async () => {
            deviceVersion = await device.refresh();
            if (!Number.isSafeInteger(deviceVersion)) throw unavailable();
          });
          return;
        }
        if (!table || !key) return;
        requireOnline();
        await awaitTables(signal, async pending => {
          const doc = table.docFrontend;
          const state = await firstValueFrom(
            doc.docState$(key).pipe(takeUntil(fromEvent(pending, 'abort')))
          );
          if (state.syncRemoved) throw denied();
          if (state.localError) throw unavailable();
          if (
            !state.loaded ||
            state.updating ||
            !state.synced ||
            state.syncing ||
            state.syncErrorName ||
            state.syncErrorMessage ||
            state.syncRetrying
          )
            throw busy();
        });
        check();
      },
      current(prefix: string) {
        check();
        requireOnline();
        if (table && key) {
          const state = table.docFrontend.localState(key);
          if (state.localError) throw unavailable();
          if (!state.loaded || state.updating) throw busy();
        }
        const settings = editor.settings$.value;
        if (!settings) throw busy();
        // Compare the actual store as well as the UI snapshot. On devices
        // another window may already have saved a newer value.
        const values = Object.fromEntries(
          fields.map(key => {
            const raw = provider.get?.(key);
            const value = EditorSettingSchema.shape[key].safeParse(
              raw === undefined ? undefined : JSON.parse(raw)
            );
            if (!value.success) throw unavailable();
            if (value.data !== settings[key]) throw busy();
            return [key, value.data];
          })
        ) as Preferences;
        if (
          prior?.settings !== settings ||
          prior.target !== target ||
          prior.deviceVersion !== deviceVersion
        ) {
          prior = {
            settings,
            target,
            deviceVersion,
            version: crypto.randomUUID(),
          };
        }
        return {
          ...values,
          version: prefix + prior.version,
          scope: db ? ('account' as const) : ('device' as const),
        };
      },
      async write<K extends Key>(setting: K, value: Preferences[K]) {
        check();
        requireOnline();
        if (device) {
          const expected = deviceVersion;
          if (expected === undefined) throw unavailable();
          if (
            !(await bounded(() =>
              device.set(setting, JSON.stringify(value), expected)
            ))
          ) {
            throw new PluginError(
              'stale',
              'Review the updated editor settings'
            );
          }
          return;
        }
        editor.set<Key>(setting, value);
        if (provider.get?.(setting) !== JSON.stringify(value))
          throw unavailable();
      },
    };
  };
}
