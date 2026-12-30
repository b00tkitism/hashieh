import { recordKey, type RecordType } from '@affine/realtime/records';
import { z } from 'zod';

import { type AccessContext, unavailable } from './access-session';
import { type ConfirmChange, confirmedChange, stale } from './confirmed-change';
import { parse, PluginError } from './errors';
import { openReviewScope } from './record-bulk-scope';
import type { recordEnrollment } from './record-enrollment';
import {
  browserPush,
  browserSupportsPush,
  type PushStatus,
} from './record-push-client';
import type { WorkspaceInfo } from './workspace';

const request = z
  .object({
    action: z.enum(['status', 'enable', 'disable']),
    signal: z.instanceof(AbortSignal).optional(),
  })
  .strict();

const nativeReply = z
  .object({
    native: z.enum(['android', 'linux']),
    supported: z.boolean(),
    transport: z.enum(['unavailable', 'configured', 'disabled']),
    permission: z.enum(['granted', 'denied', 'default', 'unsupported']),
    enabled: z.boolean(),
  })
  .strict()
  .refine(
    status =>
      !status.enabled ||
      (status.supported &&
        status.transport === 'configured' &&
        status.permission === 'granted')
  );

export function pushAccess(
  access: AccessContext,
  definition: (type: string) => RecordType,
  enrollment: ReturnType<typeof recordEnrollment>,
  confirm?: ConfirmChange
) {
  return async (
    ws: WorkspaceInfo,
    type: string,
    options: z.input<typeof request>
  ): Promise<PushStatus | 'cancelled'> => {
    const { action, signal } = parse(request, options);
    signal?.throwIfAborted();
    const spec = definition(parse(recordKey, type));
    const guard = openReviewScope(
      access,
      ws,
      () => {},
      ['records.read', 'records.notify'],
      false
    );
    const { session } = guard;
    const release = guard.cancelWith(signal);
    try {
      guard.check();
      const origin = session.core.local
        ? undefined
        : session.core.access.serverOrigin();
      const native = origin?.startsWith('https://')
        ? access.host.recordPush
        : undefined;
      if (!origin || (!native && !browserSupportsPush(origin))) {
        if (action !== 'status') throw unavailable();
        return {
          supported: false,
          transport: 'unavailable',
          permission: 'unsupported',
          enabled: false,
        };
      }
      await guard.watch();
      const identity = await enrollment.connect(session, spec);
      const check = () => {
        guard.check();
        if (
          origin !== session.core.access.serverOrigin() ||
          (native
            ? access.host.recordPush !== native
            : !browserSupportsPush(origin))
        )
          throw stale();
      };
      const reauthorize = async () => {
        check();
        const next = await enrollment.connect(session, spec);
        if (
          next.accountId !== identity.accountId ||
          next.authority.enrollmentId !== identity.authority.enrollmentId ||
          next.authority.policyVersion !== identity.authority.policyVersion
        )
          throw stale();
        check();
      };
      if (native) {
        const invoke = async (operation: typeof action) => {
          check();
          const send = (action: typeof operation) =>
            native({ origin, account: identity.accountId, action });
          const answer = await send(operation).catch(() => undefined);
          const result = nativeReply.safeParse(answer);
          try {
            check();
          } catch (error) {
            // A native notification permission prompt can outlive a session.
            if (operation === 'enable' && result.success && result.data.enabled)
              await send('disable').catch(() => {});
            throw error;
          }
          if (!result.success) throw unavailable();
          return result.data;
        };
        const current = await invoke('status');
        if (
          action === 'status' ||
          (action === 'enable' &&
            (current.enabled ||
              !current.supported ||
              current.transport !== 'configured' ||
              current.permission === 'denied'))
        )
          return current;
        return await confirmedChange(access, session, confirm, async () => ({
          proposal: {
            kind: 'record-follow',
            type,
            ownerId: identity.accountId,
            change: { action, id: origin, native: current.native },
          },
          authorize: reauthorize,
          commit: () => invoke(action),
        }));
      }
      const client = browserPush(
        origin,
        identity.accountId,
        session.signal,
        check
      );
      const current = await client.inspect().catch(() => undefined);
      check();
      if (!current) {
        if (action !== 'status') throw unavailable();
        return {
          supported: true,
          transport: 'unavailable',
          permission: Notification.permission,
          enabled: false,
        };
      }
      if (
        action === 'status' ||
        (action === 'enable' &&
          (current.status.enabled ||
            !current.key ||
            current.status.permission === 'denied'))
      )
        return current.status;
      let permission: Promise<NotificationPermission> | undefined;
      return await confirmedChange(access, session, confirm, async () => ({
        proposal: {
          kind: 'record-follow',
          type,
          ownerId: identity.accountId,
          change: { action, id: origin },
        },
        accepted: () => {
          check();
          if (action === 'enable')
            permission =
              Notification.permission === 'default'
                ? Notification.requestPermission().catch(
                    () => 'denied' as const
                  )
                : Promise.resolve(Notification.permission);
        },
        authorize: async () => {
          if (permission) await permission;
          await reauthorize();
        },
        commit: async () => {
          check();
          if (action === 'disable') return client.disable(current);
          if (!current.key || !permission) throw unavailable();
          return client.enable(current.key, await permission);
        },
      }));
    } catch (error) {
      session.validate();
      // Browser errors and network responses may include a subscription URL.
      if (error instanceof PluginError) throw error;
      throw unavailable();
    } finally {
      release();
      guard.close();
    }
  };
}
