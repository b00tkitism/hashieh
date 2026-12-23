import { PluginError, type PluginErrorCode } from './errors';
import { abortable, type Lifetime } from './lifetime';

const codes = new Map<string, PluginErrorCode>([
  ['NotAllowedError', 'permission_denied'],
  ['SecurityError', 'permission_denied'],
  ['NotFoundError', 'not_found'],
  ['NoModificationAllowedError', 'busy'],
  ['QuotaExceededError', 'quota'],
  ['DataError', 'invalid'],
]);

// Browsers report refused, missing and full targets with DOMExceptions.
export function platformError(error: unknown) {
  const code = error instanceof Error && codes.get(error.name);
  return code ? new PluginError(code, error.message, { cause: error }) : error;
}

export function callSignals(lifetime: Lifetime, signal?: AbortSignal) {
  const signals = signal
    ? AbortSignal.any([signal, lifetime.signal])
    : lifetime.signal;
  signals.throwIfAborted();
  return signals;
}

// Dialogs and permission prompts can stay open after the plugin stops.
export async function platformCall<T>(
  lifetime: Lifetime,
  work: Promise<T>,
  signal = lifetime.signal
): Promise<T> {
  try {
    return await abortable(signal, work);
  } catch (error) {
    lifetime.assertActive();
    throw signal.aborted ? error : platformError(error);
  } finally {
    lifetime.assertActive();
  }
}
