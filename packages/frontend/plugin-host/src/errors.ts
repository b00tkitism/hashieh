import type { AIErrorCode } from './ai-error';

export type PluginErrorCode =
  | 'disposed'
  | 'missing_capability'
  | 'permission_denied'
  | 'read_only'
  | 'closed'
  | 'not_found'
  | 'not_downloaded'
  | 'stale'
  | 'conflict'
  | 'quota'
  | 'version'
  | 'busy'
  | 'limit'
  | 'timeout'
  | 'offline'
  | 'unavailable'
  | 'provider_failed'
  | 'invalid';

type Details = { retryAfterMs?: number; provider?: string; cause?: unknown };

// The public meaning of each code is documented in the SDK's errors.d.ts.
// Plugins branch on the code, so changing one is a breaking change; the
// message is for people and may change.
export class PluginError extends Error {
  override readonly name: 'PluginError' | 'AIError' = 'PluginError';
  readonly retryAfterMs?: number;
  /** The plugin that a call was for, if the call itself failed. */
  readonly provider?: string;

  constructor(
    readonly code: PluginErrorCode | AIErrorCode,
    message: string,
    { retryAfterMs, provider, cause }: Details = {}
  ) {
    // A browser's own error can have no text, as Chromium's for a full disk.
    // People would see an empty status.
    super(
      message ||
        (code === 'quota'
          ? 'Storage is full'
          : `Failed: ${code.replaceAll('_', ' ')}`),
      cause === undefined ? undefined : { cause }
    );
    this.retryAfterMs = retryAfterMs;
    this.provider = provider;
  }
}

/** Only the host constructs this failure while breaking an activation cycle. */
export class ActivationCycle extends PluginError {}

/**
 * An error that can come before the texts of the app are there. Its message
 * stays in the language of that moment.
 */
export class TranslatedError extends Error {
  constructor(
    readonly text: () => string,
    options?: ErrorOptions
  ) {
    super(text(), options);
  }
}

/** Text that is made when it is shown. */
export class LateText {
  constructor(private readonly text: () => string) {}

  toString() {
    return this.text();
  }
}

export type ErrorTexts = (string | LateText)[];

// Text for people, never empty. String(error) puts the class name first.
export const errorText = (error: unknown) =>
  (error instanceof TranslatedError && error.text()) ||
  (error instanceof Error && error.message) ||
  String(error) ||
  'Unknown error';

// Check input with a schema, keeping its message without exposing its class.
export function parse<T>(
  schema: {
    safeParse(
      value: unknown
    ): { success: true; data: T } | { success: false; error: Error };
  },
  value: unknown
): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new PluginError('invalid', result.error.message, {
      cause: result.error,
    });
  }
  return result.data;
}

// Browsers report a full disk or origin with a DOMException. Its text names
// functions and keys, which only helps in the console.
export function storageError(error: unknown) {
  return error instanceof Error && error.name === 'QuotaExceededError'
    ? new PluginError('quota', '', { cause: error })
    : error;
}

export async function stored<T>(write: Promise<T>) {
  try {
    return await write;
  } catch (error) {
    throw storageError(error);
  }
}
