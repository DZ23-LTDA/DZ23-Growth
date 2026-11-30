export type AccountFlowErrorCode =
  | 'AUTH_EMAIL_ALREADY_REGISTERED'
  | 'AUTH_REGISTER_FAILED'
  | 'AUTH_RESET_TOKEN_INVALID'
  | 'AUTH_OTP_INVALID'
  | 'AUTH_OTP_RATE_LIMITED'
  | 'CLAIM_TOKEN_INVALID'
  | 'CLAIM_TOKEN_ALREADY_ACCEPTED'
  | 'SOFIA_BEARER_REQUIRED'
  | 'SOFIA_BEARER_INVALID';

export class AccountFlowError extends Error {
  constructor(
    readonly code: AccountFlowErrorCode,
    message: string,
    readonly statusCode = statusCodeForAccountFlow(code),
  ) {
    super(message);
    this.name = 'AccountFlowError';
  }
}

function statusCodeForAccountFlow(code: AccountFlowErrorCode): number {
  if (code === 'AUTH_EMAIL_ALREADY_REGISTERED') {
    return 409;
  }

  if (code === 'AUTH_OTP_RATE_LIMITED') {
    return 429;
  }

  if (code === 'AUTH_REGISTER_FAILED') {
    return 503;
  }

  if (code === 'SOFIA_BEARER_REQUIRED' || code === 'SOFIA_BEARER_INVALID') {
    return 401;
  }

  if (code.startsWith('CLAIM_')) {
    return 404;
  }

  return 400;
}
