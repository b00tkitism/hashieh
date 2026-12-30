import { unavailable } from './access-session';

function hex(values: Uint8Array) {
  return Array.from(values, byte => byte.toString(16).padStart(2, '0')).join(
    ''
  );
}

/** Only the verifier is sent during management. The raw bytes can be
 * rendered once by the native review and are never part of its proposal. */
export async function submissionCredential() {
  if (!globalThis.crypto?.subtle) throw unavailable();
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const encoded = new TextEncoder().encode(hex(bytes));
  let shown = false;
  let closed = false;
  const clear = () => {
    closed = true;
    bytes.fill(0);
  };
  try {
    const verifier = hex(
      new Uint8Array(await crypto.subtle.digest('SHA-256', encoded))
    );
    return {
      verifier,
      take() {
        if (closed) return;
        const token = hex(bytes);
        shown = true;
        clear();
        return token;
      },
      shown: () => shown,
      clear,
    };
  } catch {
    clear();
    throw unavailable();
  } finally {
    encoded.fill(0);
  }
}
