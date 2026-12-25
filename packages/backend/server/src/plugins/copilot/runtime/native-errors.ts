import {
  CopilotPromptInvalid,
  CopilotProviderSideError,
  CopilotQuotaExceeded,
  NetworkError,
  NoCopilotProviderAvailable,
} from '../../../base';

const LLM_TIMEOUT_ERROR_PREFIX = 'llm_timeout:';

/** Which part of the way to the provider failed. The app has a text for each. */
export type ProviderFailure =
  | 'key'
  | 'credit'
  | 'limit'
  | 'unavailable'
  | 'unreachable'
  /** It says that it does not have the model. */
  | 'model'
  /** It did not take the request for another reason. */
  | 'request'
  /** No model takes pictures. This one never reached a provider. */
  | 'pictures';

const PROVIDER_STATUS: Record<string, ProviderFailure> = {
  400: 'request',
  401: 'key',
  402: 'credit',
  403: 'key',
  404: 'request',
  413: 'request',
  422: 'request',
  429: 'limit',
};

/** In quotes, which JSON can escape, or with a sign that no plain word has. */
const MODEL_NAME = String.raw`(?:\\?["'\x60][^\s"'\x60]+["'\x60]|(?=[^\s"'\x60]*[\d/-])[^\s"'\x60:]+)`;
/**
 * Each provider has its own words, and DeepSeek has changed them before. Only a
 * name may stand between the model and what is wrong with it: a request can
 * also fail because something else was not found.
 */
const UNKNOWN_MODEL = new RegExp(
  [
    'model_not_found',
    String.raw`\bmodel names are\b.{0,300}\bbut you passed\b`,
    String.raw`not_found_error.{0,60}\bmodel:`,
    String.raw`\b(?:invalid|unknown|no such|not a valid) model(?:\s*(?:$|[^\w\s])|\s+(?:name|id|identifier|specified)\b|\s+${MODEL_NAME})`,
    String.raw`(?<!\b(?:of|by|for|from|in|with) (?:the |this |that |a )?)\bmodels?(?: with)?(?: name| id)?(?:[\s/]+${MODEL_NAME})?\s+(?:(?:(?:is|was|does|could|can) ?)?not (?:be )?(?:exist|found|supported)|doesn't exist|is no longer available|(?:is|was|has been) deprecated)\b`,
    // Not when no endpoint takes the tools or the settings of the request.
    String.raw`\bno endpoints found for ${MODEL_NAME}`,
  ].join('|'),
  'i'
);

/** The answer of the provider can hold a part of the key, so it stays here. */
function providerFailure(message: string, source: string) {
  const status = /^upstream returned status (\d{3})\b/.exec(message)?.[1];
  const known = status ? PROVIDER_STATUS[status] : undefined;
  const kind: ProviderFailure | undefined = status
    ? known === 'request' && UNKNOWN_MODEL.test(message)
      ? 'model'
      : (known ?? (Number(status) >= 500 ? 'unavailable' : undefined))
    : /^http (?:transport|timeout) error:/.test(message)
      ? 'unreachable'
      : message.startsWith(LLM_TIMEOUT_ERROR_PREFIX) ||
          message === 'copilot stream deadline exceeded'
        ? 'unavailable'
        : undefined;
  return (
    kind &&
    new CopilotProviderSideError({
      provider: source,
      kind,
      message: status ? `status ${status}` : 'no answer',
    })
  );
}

/**
 * For an answer that a person waits for. Other callers read the native text.
 * The `source` of the route tells whose key it was.
 */
export function mapAnswerError(error: unknown, source = 'server'): unknown {
  const message = nativeReason(error);
  return (
    (message !== undefined && providerFailure(message, source)) ||
    mapNativeSemanticError(error)
  );
}

/** A question that only its picture explains, and no model that can see it. */
export function picturesUnsupported(cause: unknown) {
  const error = new CopilotProviderSideError({
    provider: 'server',
    kind: 'pictures' satisfies ProviderFailure,
    message: 'no model takes pictures',
  });
  error.cause = cause;
  return error;
}

/** Too many requests for the moment, whether already mapped or not. */
export function isRateLimited(error: unknown) {
  const mapped = mapAnswerError(error);
  return (
    mapped instanceof CopilotProviderSideError && mapped.data?.kind === 'limit'
  );
}

/** Reasons of the native router for which no model can take a request. */
const NO_ROUTE = new Set([
  'byok_disabled',
  'managed_preset_unavailable',
  'managed_target_unavailable',
  'no_compatible_target',
  'target_unavailable',
]);

function nativeErrorMessage(error: unknown) {
  if (error instanceof Error) {
    return error.message;
  }
  if (
    error &&
    typeof error === 'object' &&
    typeof (error as { message?: unknown }).message === 'string'
  ) {
    return (error as { message: string }).message;
  }
  return typeof error === 'string' ? error : undefined;
}

function nativeReason(error: unknown) {
  return nativeErrorMessage(error)?.replace(
    /^\[affine-runtime:[a-z0-9_]+\]\s*/,
    ''
  );
}

/** Also knows the errors that `mapNativeSemanticError` made of the reasons. */
export function isRouteUnavailable(error: unknown): boolean {
  const reason = nativeReason(error);
  return (
    (reason !== undefined && NO_ROUTE.has(reason)) ||
    ((error instanceof CopilotPromptInvalid ||
      error instanceof NoCopilotProviderAvailable) &&
      error.cause !== undefined &&
      isRouteUnavailable(error.cause))
  );
}

export function mapNativeSemanticError(error: unknown): unknown {
  const message = nativeReason(error);
  if (
    message === 'managed_target_unavailable' ||
    message === 'target_unavailable'
  ) {
    const unavailable = new CopilotPromptInvalid(
      'The selected AI model is unavailable. Choose an available model and try again.'
    );
    unavailable.cause = error;
    return unavailable;
  }
  if (message !== undefined && NO_ROUTE.has(message)) {
    // Chat tells the user to set up a provider.
    const missing = new NoCopilotProviderAvailable({ modelId: 'auto' });
    missing.cause = error;
    return missing;
  }
  if (message === 'access_unavailable') {
    return new CopilotQuotaExceeded();
  }
  if (message?.startsWith(LLM_TIMEOUT_ERROR_PREFIX)) {
    return new NetworkError(
      message.slice(LLM_TIMEOUT_ERROR_PREFIX.length).trim() ||
        'LLM request timed out'
    );
  }
  return error;
}
