export type AuthPluginErrorCode =
  | 'AUTH_INVALID_TOKEN'
  | 'AUTH_MALFORMED_HEADER'
  | 'AUTH_TOKEN_EXPIRED'
  | 'AUTH_REQUIRED'
  | 'AUTH_PERMISSION_DENIED'
  | 'AUTH_STEP_UP_REQUIRED'
  | 'SECOND_FACTOR_SETUP_REQUIRED'
  | 'SECOND_FACTOR_CONFIRMATION_REQUIRED'
  | 'AUTH_USER_NOT_FOUND'
  | 'AUTH_USER_INACTIVE'
  | 'AUTH_USER_BLOCKED'
  | 'SESSION_EXPIRED'
  | 'SESSION_REVOKED'
  | 'AUTH_REFRESH_INVALID'
  | 'AUTH_REFRESH_REUSED'
  | 'AUTH_REFRESH_SESSION_EXPIRED'
  | 'AUTH_REFRESH_SESSION_REVOKED';

export class AuthPluginError extends Error {
  constructor(
    readonly code: AuthPluginErrorCode,
    message: string,
    readonly statusCode = code === 'AUTH_PERMISSION_DENIED' || code === 'AUTH_STEP_UP_REQUIRED' ? 403 : 401,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'AuthPluginError';
  }

  toJSON(): { name: string; code: AuthPluginErrorCode; message: string; statusCode: number } {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      statusCode: this.statusCode,
    };
  }
}
