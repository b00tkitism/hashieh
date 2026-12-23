import { PluginError } from './errors';

export type AIErrorCode =
  | 'cancelled'
  | 'offline'
  | 'unavailable'
  | 'permission_denied'
  | 'quota'
  | 'rate_limited'
  | 'timeout'
  | 'transport'
  | 'provider'
  | 'filtered'
  | 'invalid_output'
  | 'invalid_request'
  | 'limit_exceeded'
  | 'stale_context'
  | 'busy'
  | 'tool_unavailable'
  | 'invalid_schema'
  | 'duplicate_request'
  | 'stale_proposal'
  | 'conflict'
  | 'tool_failed';

const messages: Record<AIErrorCode, string> = {
  cancelled: 'AI request cancelled.',
  offline: 'AI requires a network connection.',
  unavailable: 'AI is not available in this context.',
  permission_denied: 'AI permission is required.',
  quota: 'AI usage limit reached.',
  rate_limited: 'AI is busy. Try again later.',
  timeout: 'AI request timed out.',
  transport: 'AI connection interrupted. Retry the request.',
  provider: 'AI provider could not complete the request.',
  filtered: 'The AI provider declined to answer this request.',
  invalid_output: 'The AI answer does not have the requested form.',
  invalid_request: 'Invalid AI request.',
  limit_exceeded: 'The AI request or answer exceeded a size limit.',
  stale_context: 'AI context changed. Retry from the current document.',
  busy: 'Too many AI requests are running.',
  tool_unavailable: 'This AI action is no longer available.',
  invalid_schema: 'The AI action schema is invalid or unbounded.',
  duplicate_request: 'This AI action request has already been received.',
  stale_proposal:
    'This proposed edit has expired or changed. Request a new preview.',
  conflict: 'The document changed. Request a new preview.',
  tool_failed: 'The plugin could not complete this AI action.',
};

export const isAIErrorCode = (code: PropertyKey): code is AIErrorCode =>
  Object.hasOwn(messages, code);

export class AIError extends PluginError {
  override readonly name = 'AIError';
  declare readonly code: AIErrorCode;

  /** `detail` can reach the chat. It must not quote notes or private data. */
  constructor(
    code: AIErrorCode,
    readonly detail?: string,
    options?: { retryAfterMs?: number; cause?: unknown }
  ) {
    super(
      code,
      detail ? `${messages[code]} ${detail}` : messages[code],
      options
    );
  }
}

export function safeAIError(
  error: unknown,
  fallback: AIErrorCode = 'provider'
): AIError {
  if (
    error &&
    typeof error === 'object' &&
    'name' in error &&
    error.name === 'AIError' &&
    'code' in error &&
    typeof error.code === 'string' &&
    Object.hasOwn(messages, error.code)
  ) {
    const delay = 'retryAfterMs' in error ? error.retryAfterMs : undefined;
    return new AIError(
      error.code as AIErrorCode,
      undefined,
      typeof delay === 'number' && Number.isFinite(delay) && delay >= 0
        ? { retryAfterMs: delay }
        : undefined
    );
  }
  return new AIError(fallback);
}
