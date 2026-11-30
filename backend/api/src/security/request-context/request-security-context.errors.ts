export type RequestSecurityContextErrorCode =
  | 'REQUEST_CONTEXT_ACTOR_INCONSISTENT'
  | 'REQUEST_CONTEXT_COMPANY_FORBIDDEN'
  | 'REQUEST_CONTEXT_IP_INVALID';

export class RequestSecurityContextError extends Error {
  constructor(
    readonly code: RequestSecurityContextErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'RequestSecurityContextError';
  }

  toJSON(): { name: string; code: RequestSecurityContextErrorCode; message: string } {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
    };
  }
}
