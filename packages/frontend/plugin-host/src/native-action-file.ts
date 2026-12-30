import type { NativeActionClient } from '../types/preload';
import type { AccessContext } from './access-session';
import { type ConfirmChange, confirmedChange } from './confirmed-change';
import { PluginError } from './errors';
import {
  limit,
  nativeActionScope,
  nativeSend,
  stale,
  support,
  unavailable,
} from './native-action-access';
import { actionId } from './native-action-contract';
import type { WorkspaceInfo } from './workspace';

const maximum = 4 * 1024 * 1024;
const waiting = new WeakSet<AccessContext['host']>();

export async function receiveSharedFile(
  context: AccessContext,
  native: NativeActionClient,
  confirm: ConfirmChange | undefined,
  ws: WorkspaceInfo,
  signal?: AbortSignal
): Promise<File | null> {
  if (waiting.has(context.host))
    throw new PluginError('busy', 'A shared file is already under review');
  const scope = nativeActionScope(context, ws, 'files.shared', signal);
  waiting.add(context.host);
  try {
    if (!(await support(native, scope.signal)).sharedFile) throw unavailable();
    await scope.start();
    const offer = await nativeSend(native, { type: 'incoming' }, scope.signal);
    scope.check();
    if (offer.status === 'empty') return null;
    if (offer.status === 'limit') throw limit();
    if (offer.status !== 'incoming') throw unavailable();
    const { id, size, name, mime } = offer;
    if (
      !actionId(id) ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      typeof name !== 'string' ||
      !name.trim() ||
      name.length > 160 ||
      /[/\\\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(name) ||
      typeof mime !== 'string' ||
      !/^[a-z0-9!#$&^_.+-]{1,64}\/[a-z0-9!#$&^_.+-]{1,90}$/.test(mime)
    )
      throw unavailable();
    if (size > maximum) throw limit();
    const result = await confirmedChange<File>(
      context,
      scope.session,
      confirm,
      async () => ({
        proposal: { kind: 'native-action', action: 'file', name, size, mime },
        authorize: scope.authorize,
        commit: async () => {
          scope.check();
          const reply = await nativeSend(
            native,
            { type: 'read', id },
            scope.signal
          );
          if (reply.status === 'limit') throw limit();
          if (reply.status === 'stale') throw stale();
          if (
            reply.status !== 'read' ||
            reply.id !== id ||
            typeof reply.data !== 'string' ||
            reply.data.length !== Math.ceil(size / 3) * 4
          )
            throw unavailable();
          // A provider can take time to open. Reauthorize before delivering
          // any bytes to the caller, even if the native read already finished.
          await scope.authorize();
          let decoded: string;
          try {
            decoded = atob(reply.data);
          } catch {
            throw unavailable();
          }
          if (decoded.length !== size) throw stale();
          const bytes = new Uint8Array(size);
          for (let i = 0; i < size; i++) bytes[i] = decoded.charCodeAt(i);
          return new File([bytes], name, { type: mime });
        },
      })
    );
    scope.check();
    return result === 'cancelled' ? null : result;
  } finally {
    waiting.delete(context.host);
    scope.close();
  }
}
