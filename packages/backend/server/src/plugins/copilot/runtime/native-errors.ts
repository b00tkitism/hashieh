import {
  CopilotPromptInvalid,
  CopilotQuotaExceeded,
  NetworkError,
  NoCopilotProviderAvailable,
} from '../../../base';

const LLM_TIMEOUT_ERROR_PREFIX = 'llm_timeout:';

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
