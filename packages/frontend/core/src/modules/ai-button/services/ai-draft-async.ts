export function withDraftAbort<Value>(
  operation: Promise<Value>,
  signal: AbortSignal
): Promise<Value> {
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', abort);
    const abort = () => {
      cleanup();
      reject(
        signal.reason ??
          new DOMException('AI draft operation was cancelled', 'AbortError')
      );
    };
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    operation.then(
      value => {
        cleanup();
        if (signal.aborted) abort();
        else resolve(value);
      },
      error => {
        cleanup();
        reject(error);
      }
    );
  });
}
