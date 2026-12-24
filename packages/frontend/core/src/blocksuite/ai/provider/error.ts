abstract class BaseAIError extends Error {
  abstract readonly type: AIErrorType;
}

export enum AIErrorType {
  GeneralNetworkError = 'GeneralNetworkError',
  PaymentRequired = 'PaymentRequired',
  Unauthorized = 'Unauthorized',
  RequestTimeout = 'RequestTimeout',
  AIUnavailable = 'AIUnavailable',
  ProviderFailed = 'ProviderFailed',
  SelectedSourcesProcessing = 'SelectedSourcesProcessing',
  SelectedSourcesFailed = 'SelectedSourcesFailed',
  SelectedSourcesUnavailable = 'SelectedSourcesUnavailable',
  SelectedSourcesLimitExceeded = 'SelectedSourcesLimitExceeded',
  SentSourcesChanged = 'SentSourcesChanged',
  RequestNotKept = 'RequestNotKept',
}

export class UnauthorizedError extends BaseAIError {
  readonly type = AIErrorType.Unauthorized;

  constructor() {
    super('Unauthorized');
  }
}

// user has used up the quota
export class PaymentRequiredError extends BaseAIError {
  readonly type = AIErrorType.PaymentRequired;

  constructor() {
    super('Payment required');
  }
}

// general 500x error
export class GeneralNetworkError extends BaseAIError {
  readonly type = AIErrorType.GeneralNetworkError;

  constructor(
    message: string = 'Network error',
    /** The server could not be reached, or the line broke. */
    readonly disconnected = false
  ) {
    super(message);
  }
}

/** AI is `off` on this server, or nobody has set up a model for the request. */
export class AIUnavailableError extends BaseAIError {
  readonly type = AIErrorType.AIUnavailable;

  constructor(
    readonly reason: 'off' | 'no-provider',
    message: string
  ) {
    super(message);
  }
}

/** What the server says about a provider that did not answer. */
export type AIProviderFailure =
  | 'key'
  | 'credit'
  | 'limit'
  | 'unavailable'
  | 'unreachable';

export class AIProviderFailedError extends BaseAIError {
  readonly type = AIErrorType.ProviderFailed;

  constructor(readonly reason: AIProviderFailure) {
    super('AI provider failed');
  }
}

// request timeout
export class RequestTimeoutError extends BaseAIError {
  readonly type = AIErrorType.RequestTimeout;

  constructor(message: string = 'Request timeout') {
    super(message);
  }
}

export class SelectedSourcesProcessingError extends BaseAIError {
  readonly type = AIErrorType.SelectedSourcesProcessing;

  constructor(message: string) {
    super(message);
  }
}

export class SelectedSourcesFailedError extends BaseAIError {
  readonly type = AIErrorType.SelectedSourcesFailed;

  constructor(message: string) {
    super(message);
  }
}

export class SelectedSourcesUnavailableError extends BaseAIError {
  readonly type = AIErrorType.SelectedSourcesUnavailable;

  constructor(message: string) {
    super(message);
  }
}

export class SelectedSourcesLimitExceededError extends BaseAIError {
  readonly type = AIErrorType.SelectedSourcesLimitExceeded;

  constructor(message: string) {
    super(message);
  }
}

// the server keeps the message with the sources it was created with
export class SentSourcesChangedError extends BaseAIError {
  readonly type = AIErrorType.SentSourcesChanged;

  constructor(message: string) {
    super(message);
  }
}

// the request never left the place where it was typed
export class RequestNotKeptError extends BaseAIError {
  readonly type = AIErrorType.RequestNotKept;

  constructor(message: string) {
    super(message);
  }
}

export type AIError =
  | UnauthorizedError
  | PaymentRequiredError
  | GeneralNetworkError
  | RequestTimeoutError
  | AIUnavailableError
  | AIProviderFailedError
  | SelectedSourcesProcessingError
  | SelectedSourcesFailedError
  | SelectedSourcesUnavailableError
  | SelectedSourcesLimitExceededError
  | SentSourcesChangedError
  | RequestNotKeptError;
