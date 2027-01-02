export type PublicAuthErrorCode =
  | 'AUTH_REGISTER_FAILED'
  | 'AUTH_RESET_TOKEN_INVALID'
  | 'AUTH_RESET_SECOND_FACTOR_REQUIRED'
  | 'AUTH_EMAIL_PROOF_REQUIRED'
  | 'AUTH_SECOND_FACTOR_REQUEST_INVALID'
  | 'AUTH_SECOND_FACTOR_REQUEST_CLOSED'
  | 'AUTH_SECOND_FACTOR_REQUEST_RECENT'
  | 'AUTH_SECOND_FACTOR_REQUEST_OUTDATED'
  | 'AUTH_SECOND_FACTOR_REQUEST_ANSWERED'
  | 'AUTH_SECOND_FACTOR_REQUEST_OWN'
  | 'TEAM_EMAIL_PROOF_NOT_PENDING'
  | 'TEAM_EMAIL_UNAVAILABLE'
  | 'CLAIM_TOKEN_INVALID'
  | 'CLAIM_TOKEN_ALREADY_ACCEPTED'
  | 'TEAM_INVITATION_INVALID'
  | 'TEAM_INVITATION_PASSWORD_REQUIRED'
  | 'TEAM_INVITATION_USER_UNAVAILABLE'
  | 'TEAM_INVITATION_MEMBERSHIP_UNAVAILABLE'
  | 'TEAM_INVITATION_COMPANY_ACCESS_REVOKED'
  | 'PASSWORD_EMPTY'
  | 'PASSWORD_TOO_SHORT'
  | 'PASSWORD_COMMON'
  | 'PASSWORD_BREACHED'
  | 'PASSWORD_CONTAINS_EMAIL'
  | 'PASSWORD_CONTAINS_NAME'
  | 'AUTH_PASSWORD_CURRENT_INVALID'
  | 'AUTH_REAUTH_REQUIRED'
  | 'AUTH_LAST_SIGN_IN_METHOD'
  | 'AUTH_PASSWORD_REUSE_DENIED'
  | 'AUTH_REFRESH_INVALID'
  | 'AUTH_REFRESH_REUSED'
  | 'AUTH_REFRESH_SESSION_EXPIRED'
  | 'AUTH_REFRESH_SESSION_REVOKED'
  | 'AUTH_LOGOUT_SESSION_MISMATCH'
  | 'AUTH_LOGOUT_SESSION_NOT_FOUND'
  | 'AUTH_SESSION_FORBIDDEN'
  | 'OAUTH_REGISTRATION_DISABLED'
  | 'AUTH_SESSION_NOT_FOUND'
  | 'LOGIN_INVALID_INPUT'
  | 'LOGIN_USER_NOT_FOUND'
  | 'LOGIN_USER_INACTIVE'
  | 'LOGIN_BRUTE_FORCE_BLOCKED'
  | 'LOGIN_CREDENTIAL_NOT_FOUND'
  | 'LOGIN_CREDENTIAL_INACTIVE'
  | 'LOGIN_PASSWORD_INVALID'
  | 'CREDENTIALS_UNAVAILABLE'
  | 'AUTH_TEMPORARILY_UNAVAILABLE'
  | 'LOGIN_MEMBERSHIP_NOT_FOUND'
  | 'LOGIN_TENANT_SELECTION_REQUIRED'
  | 'LOGIN_TOKEN_ISSUE_FAILED'
  | 'GOOGLE_AUTH_NOT_CONFIGURED'
  | 'GOOGLE_TOKEN_INVALID'
  | 'GOOGLE_IDENTITY_UNVERIFIED'
  | 'GOOGLE_IDENTITY_CONFLICT'
  | 'AUTH_SESSION_COOKIE_MISMATCH'
  | 'COMPANY_NOT_ALLOWED'
  | 'COMPANY_SUSPENDED'
  | 'TOTP_CODE_INVALID'
  | 'TOTP_CHALLENGE_INVALID'
  | 'TOTP_LOCKED'
  | 'TOTP_ALREADY_ENABLED'
  | 'TOTP_NOT_ENABLED'
  | 'TOTP_SETUP_REQUIRED'
  | 'TOTP_UNAVAILABLE';

export class PublicAuthError extends Error {
  constructor(
    readonly code: PublicAuthErrorCode,
    message: string,
    readonly statusCode = statusCodeForPublicAuthError(code),
    /** Surfaced to the client only for answered 4xx responses. */
    readonly details: Record<string, unknown> = {},
    options: PublicAuthErrorOptions = {},
  ) {
    super(message);
    this.name = 'PublicAuthError';
    if (options.expose) this.expose = true;
    if (options.responseHeaders) this.responseHeaders = { ...options.responseHeaders };
  }

  /** A 5xx keeps its message only when it was written for the client. */
  readonly expose?: true;
  /** Response headers the error handler applies (e.g. `Retry-After`). */
  readonly responseHeaders?: Record<string, string>;
}

export type PublicAuthErrorOptions = {
  expose?: boolean;
  responseHeaders?: Record<string, string>;
};

export const AUTH_TEMPORARILY_UNAVAILABLE_MESSAGE =
  'Login indisponível no momento. Tente novamente em alguns minutos.';
/** Sessão, usuário ou vínculo que o servidor não conseguiu ler: não é recusa, é para tentar de novo. */
export const ACCESS_CHECK_UNAVAILABLE_MESSAGE =
  'Não foi possível conferir o seu acesso agora. Tente de novo em instantes.';
export const AUTH_TEMPORARILY_UNAVAILABLE_RETRY_AFTER_SECONDS = 30;

/**
 * O registro de tentativas é a defesa contra força bruta: sem ele não há
 * como contar falhas, então o login para de vez (503) em vez de autenticar
 * sem proteção ou de cair num 500 genérico.
 */
export function authTemporarilyUnavailableError(message: string = AUTH_TEMPORARILY_UNAVAILABLE_MESSAGE): PublicAuthError {
  return new PublicAuthError(
    'AUTH_TEMPORARILY_UNAVAILABLE',
    message,
    503,
    {},
    {
      expose: true,
      responseHeaders: { 'Retry-After': String(AUTH_TEMPORARILY_UNAVAILABLE_RETRY_AFTER_SECONDS) },
    },
  );
}

function statusCodeForPublicAuthError(code: PublicAuthErrorCode): number {
  if (
    code === 'LOGIN_INVALID_INPUT' ||
    code === 'AUTH_RESET_TOKEN_INVALID' ||
    code === 'AUTH_SECOND_FACTOR_REQUEST_INVALID' ||
    code === 'TEAM_INVITATION_PASSWORD_REQUIRED' ||
    code === 'PASSWORD_EMPTY' ||
    code === 'PASSWORD_TOO_SHORT' ||
    code === 'PASSWORD_COMMON' ||
    code === 'PASSWORD_BREACHED' ||
    code === 'PASSWORD_CONTAINS_EMAIL' ||
    code === 'PASSWORD_CONTAINS_NAME'
    || code === 'AUTH_PASSWORD_CURRENT_INVALID'
    || code === 'AUTH_PASSWORD_REUSE_DENIED'
  ) {
    return 400;
  }

  if (
    code === 'GOOGLE_IDENTITY_CONFLICT' ||
    code === 'AUTH_LAST_SIGN_IN_METHOD' ||
    code === 'AUTH_SECOND_FACTOR_REQUEST_CLOSED' ||
    code === 'AUTH_SECOND_FACTOR_REQUEST_OUTDATED' ||
    code === 'AUTH_SECOND_FACTOR_REQUEST_ANSWERED' ||
    code === 'TEAM_EMAIL_PROOF_NOT_PENDING' ||
    code === 'TEAM_EMAIL_UNAVAILABLE' ||
    code === 'LOGIN_TENANT_SELECTION_REQUIRED'
  ) {
    return 409;
  }

  if (
    code === 'GOOGLE_TOKEN_INVALID' ||
    code === 'GOOGLE_IDENTITY_UNVERIFIED' ||
    code === 'AUTH_REFRESH_INVALID' ||
    code === 'AUTH_REFRESH_REUSED' ||
    code === 'AUTH_REFRESH_SESSION_EXPIRED' ||
    code === 'AUTH_REFRESH_SESSION_REVOKED' ||
    code === 'AUTH_LOGOUT_SESSION_MISMATCH' ||
    code === 'AUTH_LOGOUT_SESSION_NOT_FOUND' ||
    code === 'AUTH_SESSION_NOT_FOUND'
  ) {
    return 401;
  }

  // F1-FIX3 item 4: conta sem senha precisa de login recente para ligar o 2FA.
  if (code === 'AUTH_SESSION_FORBIDDEN' || code === 'OAUTH_REGISTRATION_DISABLED' || code === 'AUTH_REAUTH_REQUIRED'
    || code === 'AUTH_RESET_SECOND_FACTOR_REQUIRED' || code === 'AUTH_EMAIL_PROOF_REQUIRED' || code === 'AUTH_SECOND_FACTOR_REQUEST_OWN') {
    return 403;
  }

  // F1-E1: troca de empresa sem vínculo ativo (empresa e inquilino) ou com a empresa suspensa.
  if (code === 'COMPANY_NOT_ALLOWED' || code === 'COMPANY_SUSPENDED') {
    return 403;
  }

  // F1-E3: código errado é 400 (o desafio continua); desafio morto/expirado é 401 (volta à senha);
  // trava por excesso de erros é 429; estado do 2FA incompatível com o pedido é 409.
  if (code === 'TOTP_CODE_INVALID') return 400;
  if (code === 'TOTP_CHALLENGE_INVALID') return 401;
  if (code === 'TOTP_LOCKED') return 429;
  if (code === 'TOTP_ALREADY_ENABLED' || code === 'TOTP_NOT_ENABLED' || code === 'TOTP_SETUP_REQUIRED') return 409;
  if (code === 'TOTP_UNAVAILABLE') return 503;

  if (code === 'LOGIN_BRUTE_FORCE_BLOCKED' || code === 'AUTH_SECOND_FACTOR_REQUEST_RECENT') {
    return 429;
  }

  if (code === 'CLAIM_TOKEN_INVALID' || code === 'TEAM_INVITATION_INVALID') {
    return 404;
  }

  if (code === 'CLAIM_TOKEN_ALREADY_ACCEPTED') {
    return 409;
  }

  if (code === 'LOGIN_USER_INACTIVE' || code === 'LOGIN_CREDENTIAL_INACTIVE') {
    return 403;
  }

  // F0-D6f: o acesso à empresa foi revogado depois do convite — não é falha momentânea (503).
  if (code === 'TEAM_INVITATION_COMPANY_ACCESS_REVOKED') {
    return 403;
  }

  if (
    code === 'GOOGLE_AUTH_NOT_CONFIGURED' ||
    code === 'CREDENTIALS_UNAVAILABLE' ||
    code === 'AUTH_TEMPORARILY_UNAVAILABLE' ||
    code === 'LOGIN_TOKEN_ISSUE_FAILED' ||
    code === 'AUTH_REGISTER_FAILED' ||
    code === 'TEAM_INVITATION_USER_UNAVAILABLE' ||
    code === 'TEAM_INVITATION_MEMBERSHIP_UNAVAILABLE'
  ) {
    return 503;
  }

  return 401;
}
