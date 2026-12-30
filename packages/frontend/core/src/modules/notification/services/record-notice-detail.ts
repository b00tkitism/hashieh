import type { RecordNoticeDetails } from '@affine/realtime/record-notices';
import { Subscription } from 'rxjs';

import type { ServerRealtimeService } from '../../cloud/services/realtime';

/** The first lookup identifies the workspace. A second authorized lookup
 * runs after all permission listeners are attached, before display. */
export async function inspectRecordNotice(
  service: ServerRealtimeService,
  load: (signal: AbortSignal) => Promise<RecordNoticeDetails | null>,
  signal: AbortSignal,
  invalidate: () => void
) {
  const first = await load(signal);
  signal.throwIfAborted();
  if (!first) return null;
  const { workspaceId } = first;
  const watches = new Subscription();
  const topics = [
    'workspace.access.changed',
    'workspace.members.changed',
    'workspace.records.policy.changed',
    'workspace.extensions.changed',
  ] as const;
  const ready = new Set<string>();
  await new Promise<void>((resolve, reject) => {
    const unavailable = () => {
      if (ready.size === topics.length) invalidate();
      else reject(new Error('Cannot watch record access'));
    };
    const timeout = setTimeout(unavailable, 8000);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timeout);
        watches.unsubscribe();
        reject(signal.reason);
      },
      { once: true }
    );
    for (const topic of topics) {
      if (signal.aborted) break;
      watches.add(
        service
          .subscribe(topic, { workspaceId }, { endOnDisconnect: true })
          .subscribe({
            next(event) {
              if ('type' in event && event.type === 'ready') {
                if (ready.has(topic)) {
                  invalidate();
                  return;
                }
                ready.add(topic);
                if (ready.size === topics.length) {
                  clearTimeout(timeout);
                  resolve();
                }
              } else if (
                !(
                  'reason' in event &&
                  topic === 'workspace.access.changed' &&
                  event.reason === 'quota-state-changed'
                )
              ) {
                invalidate();
              }
            },
            error: unavailable,
            complete: unavailable,
          })
      );
    }
  });
  signal.throwIfAborted();
  const current = await load(signal);
  signal.throwIfAborted();
  if (
    !current ||
    current.id !== first.id ||
    current.type !== first.type ||
    current.workspaceId !== workspaceId ||
    current.extensionId !== first.extensionId
  )
    return null;
  return current;
}
