import type { InternalServiceAuthErrorCode } from './internal-service-auth.types.js';

export class InternalServiceAuthError extends Error {
  constructor(
    readonly code: InternalServiceAuthErrorCode,
    message: string,
    readonly statusCode = 401,
  ) {
    super(message);
    this.name = 'InternalServiceAuthError';
  }

  toJSON(): { name: string; code: InternalServiceAuthErrorCode; message: string; statusCode: number } {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      statusCode: this.statusCode,
    };
  }
}
