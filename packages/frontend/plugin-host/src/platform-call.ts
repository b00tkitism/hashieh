import { PluginError, type PluginErrorCode } from './errors';
import { abortable, type Lifetime } from './lifetime';

const codes = new Map<string, PluginErrorCode>([
  ['NotAllowedError', 'permission_denied'],
  ['SecurityError', 'permission_denied'],
  ['NotFoundError', 'not_found'],
  ['NoModificationAllowedError', 'busy'],
  ['QuotaExceededError', 'quota'],
  ['DataError', 'invalid'],
  ['NotReadableError', 'stale'],
]);

// Browsers report refused, missing and full targets with DOMExceptions.
export function platformError(error: unknown) {
  const code = error instanceof Error && codes.get(error.name);
  return code ? new PluginError(code, error.message, { cause: error }) : error;
}

// A File only refers to the file on disk, and browsers stop reading it once
// that file changes. Streams report this with a plain TypeError.
export async function readSource<T>(read: Promise<T>) {
  try {
    return await read;
  } catch (error) {
    throw new PluginError(
      'stale',
      'The file changed or was deleted after it was chosen',
      { cause: error }
    );
  }
}

export function readBlob(blob: Blob) {
  // Drawings exported in an iframe have that frame's Blob prototype. The Web
  // API brand check accepts them and rejects lookalike objects.
  Blob.prototype.slice.call(blob, 0, 0);
  return readSource(Blob.prototype.arrayBuffer.call(blob));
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
