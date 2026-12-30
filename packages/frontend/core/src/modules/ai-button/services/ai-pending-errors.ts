/** Why a request that is still held in memory could not be saved. */
export type AIPendingFailure =
  | 'storage'
  | 'full'
  | 'expired'
  | 'conflict'
  | 'source';

export class AIPendingConflictError extends Error {
  constructor() {
    super('The pending AI request changed in another view');
    this.name = 'AIPendingConflictError';
  }
}

export class AIPendingExpiredError extends Error {
  constructor() {
    super('This AI request predates retained delivery receipts');
    this.name = 'AIPendingExpiredError';
  }
}

export class AIPendingFullError extends Error {
  constructor() {
    super('The pending AI request inbox is full');
    this.name = 'AIPendingFullError';
  }
}

/** Nothing was kept: the caller still owns the only copy of the request. */
export class AIPendingCapacityError extends Error {
  constructor() {
    super('Pending AI request memory is full');
    this.name = 'AIPendingCapacityError';
  }
}

export class AIPendingSourceError extends Error {
  constructor(cause: unknown) {
    super('A pending AI request image could not be read', { cause });
    this.name = 'AIPendingSourceError';
  }
}

export function pendingFailure(error: unknown): AIPendingFailure {
  if (error instanceof AIPendingConflictError) return 'conflict';
  if (error instanceof AIPendingExpiredError) return 'expired';
  if (error instanceof AIPendingFullError) return 'full';
  if (error instanceof AIPendingSourceError) return 'source';
  return 'storage';
}
