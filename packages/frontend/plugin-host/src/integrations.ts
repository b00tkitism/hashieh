import { z } from 'zod';

import {
  type AccessContext,
  denied,
  openAccess,
  unavailable,
} from './access-session';
import { nativeCalendar } from './calendar-data';
import { type ConfirmChange, confirmedChange, stale } from './confirmed-change';
import { parse, PluginError } from './errors';
import { openIntegrationSettings } from './integration-settings';
import { available, editable } from './page-actions-access';
import type { WorkspaceInfo } from './workspace';
import { inspectWorkspace } from './workspace-inspection';

const service = z.enum(['calendar', 'readwise']);
const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
type Service = z.infer<typeof service>;
type Options = z.infer<typeof options>;
type IntegrationStatus = {
  service: Service;
  connection: 'configured' | 'disconnected';
  settings: boolean;
  sync: 'automatic' | 'review' | 'unavailable';
};

const offline = () =>
  new PluginError('offline', 'Reconnect to review an import');

export function integrationsAPI(
  context: AccessContext,
  confirm?: ConfirmChange
) {
  const { host } = context;
  const { binding } = host;
  async function status(
    ws: WorkspaceInfo,
    target: Service,
    input: Options = {}
  ): Promise<IntegrationStatus> {
    const id = parse(service, target);
    return inspectWorkspace<IntegrationStatus>(
      context,
      ws,
      { integration: 'integrations.read', local: id === 'readwise' },
      input,
      async session => {
        if (id === 'calendar') {
          const source = nativeCalendar(session);
          const { calendars } = await source.read();
          return check => {
            check();
            source.validate();
            return {
              service: id,
              connection: calendars.length ? 'configured' : 'disconnected',
              settings:
                !BUILD_CONFIG.isMobileEdition && !!binding.openSettingsPage,
              sync: calendars.length ? 'automatic' : 'unavailable',
            };
          };
        }
        const create = binding.readwise;
        const native = create?.();
        if (!native) throw unavailable();
        const connection = native.capture(
          session.workspace.id,
          session.core.local ? null : (session.account?.id ?? null)
        );
        if (!connection) throw denied();
        return check => {
          check();
          if (create !== binding.readwise || !connection.valid()) throw stale();
          return {
            service: id,
            connection: connection.configured ? 'configured' : 'disconnected',
            settings: !native.mobile && !!binding.openSettingsPage,
            sync:
              !native.mobile && connection.canImport ? 'review' : 'unavailable',
          };
        };
      }
    );
  }

  async function requestSync(
    ws: WorkspaceInfo,
    target: Service,
    input: Options = {}
  ): Promise<'completed' | 'cancelled'> {
    const { signal } = parse(options, input);
    const id = parse(service, target);
    const stop = new AbortController();
    const session = openAccess(
      context,
      ws,
      ['integrations.read', 'integrations.sync', 'workspace.write'],
      signal ? AbortSignal.any([stop.signal, signal]) : stop.signal,
      true
    );
    const { workspace, core } = session;
    const current = { id: workspace.id };
    let unwatch: (() => void) | undefined;
    let disconnect: (() => void) | undefined;
    const disconnected = () => stop.abort(offline());
    try {
      if (id !== 'readwise') throw unavailable();
      const create = binding.readwise;
      const native = create?.();
      if (!native || native.mobile) throw unavailable();
      if (globalThis.navigator?.onLine === false) throw offline();
      const connection = native.capture(
        workspace.id,
        core.local ? null : (session.account?.id ?? null)
      );
      if (!connection) throw denied();
      const check = () => {
        session.validate();
        if (
          binding.workspace !== workspace ||
          binding.readwise !== create ||
          !connection.valid()
        )
          throw stale();
        if (globalThis.navigator?.onLine === false) throw offline();
      };
      const authorize = async (docId?: string) => {
        check();
        await inspectWorkspace(
          context,
          current,
          { integration: 'integrations.read', local: true },
          { signal: session.signal },
          async () => {
            const document = docId
              ? workspace.docCollection.docs.get(docId)
              : undefined;
            const valid = () => {
              check();
              if (
                docId &&
                (!document ||
                  document !== workspace.docCollection.docs.get(docId) ||
                  !available(context, docId) ||
                  !editable(context, docId))
              )
                throw denied();
            };
            valid();
            if (
              (await binding.permission?.(
                workspace,
                docId ? 'Doc_Update' : 'Workspace_CreateDoc',
                docId,
                'fresh'
              )) !== true
            )
              throw denied();
            return fresh => {
              fresh();
              valid();
            };
          }
        );
        check();
      };
      globalThis.addEventListener?.('offline', disconnected);
      unwatch = connection.watch(() => stop.abort(stale()));
      if (!core.local) {
        await session.request(
          async () =>
            new Promise<void>(ready => {
              disconnect = core.access.watchAccess(
                'workspace.members.changed',
                () => stop.abort(stale()),
                () => stop.abort(denied()),
                { ready, offline: disconnected, quotaChanged: () => {} }
              );
            })
        );
      }
      return await confirmedChange<'completed' | 'cancelled'>(
        context,
        session,
        confirm,
        async () => {
          await authorize();
          if (!connection.canImport) throw unavailable();
          native.check();
          return {
            proposal: { kind: 'readwise-import' },
            authorize,
            async commit() {
              check();
              const timer = setTimeout(
                () =>
                  stop.abort(
                    new PluginError('timeout', 'Readwise review expired')
                  ),
                600000
              );
              try {
                const result = await native.open({
                  signal: session.signal,
                  active: () => {
                    try {
                      check();
                      return true;
                    } catch {
                      return false;
                    }
                  },
                  authorize: async docId => {
                    try {
                      await authorize(docId);
                      return true;
                    } catch (error) {
                      stop.abort(
                        error instanceof PluginError ? error : unavailable()
                      );
                      return false;
                    }
                  },
                });
                check();
                return result;
              } finally {
                clearTimeout(timer);
              }
            },
          };
        }
      );
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof PluginError) throw error;
      throw unavailable();
    } finally {
      globalThis.removeEventListener?.('offline', disconnected);
      disconnect?.();
      unwatch?.();
      stop.abort();
      session.dispose();
    }
  }

  return {
    status,
    async openSettings(
      ws: WorkspaceInfo,
      target: Service,
      input: Options = {}
    ) {
      return await openIntegrationSettings(
        context,
        ws,
        parse(service, target),
        input
      );
    },
    requestSync,
  };
}
