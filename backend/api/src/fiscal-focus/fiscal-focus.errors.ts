export class FiscalFocusError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode: number,
    readonly details?: Record<string, unknown>,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'FiscalFocusError';
  }
}

export function fiscalErrorCode(error: unknown): string {
  return error instanceof FiscalFocusError ? error.code : 'FISCAL_UNEXPECTED_ERROR';
}
