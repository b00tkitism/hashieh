import type { Workspace } from './workspace';

type Wait = NonNullable<Workspace['engine']['doc']['waitForSynced']>;

/** Legacy workspaces publish metadata through the root document. Stop
 * waiting for either upload as soon as the other one fails. */
export async function waitForNoteDelivery(
  wait: Wait,
  id: string,
  root: string | undefined,
  signal: AbortSignal
) {
  signal.throwIfAborted();
  const end = new AbortController();
  const pending = AbortSignal.any([signal, end.signal]);
  try {
    await Promise.all(
      (root === undefined ? [id] : [id, root]).map(docId =>
        wait(docId, pending, { delivered: true })
      )
    );
    signal.throwIfAborted();
  } finally {
    end.abort();
  }
}
