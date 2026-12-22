import type { Lifetime } from './lifetime';
import type { WorkspaceBinding, WorkspaceInfo } from './workspace';

export async function canReadDocument(
  binding: WorkspaceBinding,
  lifetime: Lifetime,
  workspace: WorkspaceInfo,
  id: string,
  external?: AbortSignal
) {
  const signals = [binding.session, lifetime.signal];
  if (external) signals.push(external);
  const signal = AbortSignal.any(signals);
  signal.throwIfAborted();
  const bound = binding.bindDocument(workspace, id, lifetime);
  if (!bound || !binding.docReadPermission) return false;
  const check = binding.docReadPermission;
  let abort: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const interrupted = new Promise<boolean>((resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => resolve(false), 5000);
  });
  try {
    const allowed = await Promise.race([
      interrupted,
      Promise.resolve()
        .then(() => {
          signal.throwIfAborted();
          bound.validate();
          return check(bound.workspace, id);
        })
        .catch(() => false),
    ]);
    signal.throwIfAborted();
    bound.validate();
    return allowed === true;
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
    clearTimeout(timer);
  }
}
