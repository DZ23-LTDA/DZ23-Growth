import { Argon2PasswordVerifier, JwtTokenIssuer, PasskeyError, SessionPolicy, sessionMetadataFromRequest } from '../../auth/index.js';
import { TotpError, totpServiceFor } from '../../auth/totp/index.js';
import { AuthPluginError, createJwtAuthConfig, requireAuthentication } from '../../security/index.js';
import { PublicAuthError, authTemporarilyUnavailableError } from './public-auth.errors.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { User } from '../../users/index.js';

/*
 * Confirmação de identidade da sessão aberta. Fica no token (`amr` + `auth_time`), presa à sessão que a fez: vale 5
 * minutos, cai com a sessão e some quando o token é renovado. Marcas usadas em `amr`:
 *
 *   webauthn  chave de acesso que conferiu a pessoa (biometria ou PIN)
 *   otp       código do aplicativo autenticador
 *   recovery  código de recuperação
 *   hwk       chave de acesso que NÃO conferiu a pessoa: só prova a posse
 *   pwd       senha
 *
 * As três primeiras liberam ação sensível. A senha sozinha só libera o cadastro do primeiro método; `hwk` com `pwd`
 * libera cadastrar outro. Chave de integração e agente de IA não têm sessão de pessoa: nunca passam por aqui.
 */
export const IDENTITY_CONFIRMATION_MAX_AGE_MS = 5 * 60 * 1000;
const STRONG_MARKS = ['webauthn', 'otp', 'recovery'] as const;

export type IdentityMethod = 'passkey' | 'totp' | 'recovery_code';
/** Como a pessoa se reautentica sem método forte: a senha ou, em conta sem senha, um login recente pelo Google. */
export type IdentityReauthentication = 'password' | 'recent_login';
export type IdentityOptions = { methods: IdentityMethod[]; reauthentication: IdentityReauthentication };

/** O que a pessoa tem hoje para confirmar quem é. Sem conseguir ler, 503: nunca responde "nenhum" por engano. */
export async function identityOptions(app: FastifyInstance, userId: string): Promise<IdentityOptions> {
  const [passkeys, totp, codes, reauthentication] = await Promise.all([
    passkeyCount(app, userId),
    totpServiceFor(app).isEnabled(userId),
    totpServiceFor(app).recoveryCodes(userId),
    reauthenticationFor(app, userId),
  ]).catch((error: unknown) => { throw publicTotpError(error); });
  return {
    methods: [
      ...(passkeys > 0 ? ['passkey' as const] : []),
      ...(totp ? ['totp' as const] : []),
      ...(codes.remaining > 0 ? ['recovery_code' as const] : []),
    ],
    reauthentication,
  };
}

/** Chaves de acesso só existem no banco: sem ele, fora de produção, a pessoa não tem nenhuma. */
async function passkeyCount(app: FastifyInstance, userId: string): Promise<number> {
  const connected = await app.database.health().then((health) => health.status === 'connected').catch(() => false);
  // Suspensa não confirma nada: não conta.
  if (connected) return (await app.passkeys.listActive(userId)).length;
  if (app.config.get('NODE_ENV') === 'production') throw authTemporarilyUnavailableError();
  return 0;
}

/** Até quando a confirmação desta sessão vale; undefined: não há confirmação forte recente. */
export function identityConfirmedUntil(request: FastifyRequest): Date | undefined {
  const { marks, until } = recentMarks(request);
  return STRONG_MARKS.some((mark) => marks.includes(mark)) ? until : undefined;
}

function recentMarks(request: FastifyRequest): { marks: string[]; until: Date } {
  const context = request.authContext;
  const at = context?.sessionId ? (context.authenticatedAt ?? Number.NaN) * 1000 : Number.NaN;
  const until = at + IDENTITY_CONFIRMATION_MAX_AGE_MS;
  const now = Date.now();
  return at <= now && now <= until ? { marks: context!.authenticationMethods, until: new Date(until) } : { marks: [], until: new Date(0) };
}

/** Guarda das ações sensíveis: chave de integração e certificado. */
export async function requireIdentityConfirmation(app: FastifyInstance, request: FastifyRequest): Promise<void> {
  const actor = requireAuthentication(request);
  if (!identityConfirmedUntil(request)) throw stepUpRequired(await identityOptions(app, actor.id));
}

/**
 * Guarda de quem mexe nos próprios métodos. Quem já tem algum confirma com ele, para que uma sessão roubada não
 * cadastre o método de outra pessoa; quem não tem nenhum prova a senha ou, sem senha, acabou de entrar.
 */
export async function requireMethodChangeConfirmation(app: FastifyInstance, request: FastifyRequest): Promise<void> {
  const actor = requireAuthentication(request);
  if (identityConfirmedUntil(request)) return;
  const { marks } = recentMarks(request);
  if (marks.includes('hwk') && marks.includes('pwd')) return;
  const options = await identityOptions(app, actor.id);
  if (options.methods.length > 0) throw stepUpRequired(options);
  await requireReauthentication(app, request, options.reauthentication);
}

/** A senha confirmada há pouco ou, em conta sem senha, um login recente. */
async function requireReauthentication(app: FastifyInstance, request: FastifyRequest, reauthentication: IdentityReauthentication): Promise<void> {
  if (reauthentication === 'password' ? recentMarks(request).marks.includes('pwd') : await enteredRecently(app, request)) return;
  throw new PublicAuthError(
    'AUTH_REAUTH_REQUIRED',
    reauthentication === 'password'
      ? 'Para sua segurança, confirme a senha da conta antes de continuar.'
      : 'Para sua segurança, saia e entre de novo com o Google; depois continue em até 5 minutos.',
    undefined,
    { reauthentication },
  );
}

/** Troca de senha por dentro: a senha atual já vai no pedido; quem tem outro método confirma também com ele. */
export async function requireExistingMethodConfirmation(app: FastifyInstance, request: FastifyRequest): Promise<void> {
  const { methods } = await identityOptions(app, requireAuthentication(request).id);
  if (methods.length > 0) await requireMethodChangeConfirmation(app, request);
}

/**
 * Remover chave suspensa: ela não pode pedir a si mesma nem a outra chave. Basta o código do aplicativo de quem tem o
 * segundo fator ligado ou, sem ele, a senha.
 */
export async function requireSuspendedPasskeyConfirmation(app: FastifyInstance, request: FastifyRequest): Promise<void> {
  const actor = requireAuthentication(request);
  if (identityConfirmedUntil(request)) return;
  const options = await identityOptions(app, actor.id);
  if (options.methods.includes('totp')) throw stepUpRequired(options);
  await requireReauthentication(app, request, options.reauthentication);
}

function stepUpRequired(options: IdentityOptions): AuthPluginError {
  return new AuthPluginError(
    'AUTH_STEP_UP_REQUIRED',
    options.methods.length > 0
      ? 'Confirme que é você para continuar.'
      : 'Para continuar, cadastre antes uma chave de acesso ou a verificação em duas etapas e confirme que é você.',
    403,
    options,
  );
}

/** A sessão desta requisição nasceu de um login há menos de 5 minutos (a troca de empresa herda o início). */
export async function enteredRecently(app: FastifyInstance, request: FastifyRequest): Promise<boolean> {
  const sessionId = request.authContext?.sessionId;
  const session = sessionId ? await app.sessions.getSessionById(sessionId) : undefined;
  const age = session ? Date.now() - Date.parse(session.createdAt) : Number.NaN;
  return session?.status === 'active' && session.userId === request.actor?.id && age >= 0 && age <= IDENTITY_CONFIRMATION_MAX_AGE_MS;
}

/** A conta tem senha? Sem credencial = só Google. Falha ao ler: 503 (nunca libera sem senha). */
export async function reauthenticationFor(app: FastifyInstance, userId: string): Promise<IdentityReauthentication> {
  try {
    const credential = await app.credentials.getByUserId(userId);
    // Senha aposentada quando o e-mail foi comprovado: a conta entra só com o Google até criar outra.
    return credential && credential.status !== 'revoked' ? 'password' : 'recent_login';
  } catch {
    throw new PublicAuthError('CREDENTIALS_UNAVAILABLE', 'Credentials are unavailable.');
  }
}

/** Confere a senha atual de quem já está identificado. */
export async function assertCurrentPassword(app: FastifyInstance, userId: string, password: string): Promise<void> {
  const verification = await app.credentials.verifyPassword({ userId, password, passwordVerifier: new Argon2PasswordVerifier() });
  if (verification.valid) return;
  if (verification.code === 'CREDENTIALS_UNAVAILABLE') {
    throw new PublicAuthError('CREDENTIALS_UNAVAILABLE', 'Credentials are unavailable.');
  }
  throw new PublicAuthError('AUTH_PASSWORD_CURRENT_INVALID', 'A senha atual não confere.');
}

const PASSWORD_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const PASSWORD_MAX_RECENT_FAILURES = 5;

/** Como a anterior, somando os erros no mesmo registro do login: errar aqui e errar lá esgotam o mesmo limite. */
export async function assertPasswordWithinLimit(app: FastifyInstance, user: User, password: string): Promise<void> {
  const attempts = app.authAttempts;
  const guarded = <T>(work: Promise<T>) => work.catch(() => { throw authTemporarilyUnavailableError(); });
  const failures = await guarded(attempts.countRecentFailures({ email: user.email, since: new Date(Date.now() - PASSWORD_FAILURE_WINDOW_MS) }));
  if (failures >= PASSWORD_MAX_RECENT_FAILURES) {
    throw new PublicAuthError('LOGIN_BRUTE_FORCE_BLOCKED', 'Muitas tentativas. Espere alguns minutos e tente de novo.');
  }
  try {
    await assertCurrentPassword(app, user.id, password);
  } catch (error) {
    if (error instanceof PublicAuthError && error.code === 'AUTH_PASSWORD_CURRENT_INVALID') {
      await guarded(attempts.recordAttempt({ email: user.email, status: 'failed', reason: 'LOGIN_PASSWORD_INVALID', passwordProvided: true }));
    }
    throw error;
  }
}

/** Token novo da MESMA sessão, com a confirmação feita agora. Inquilino, empresas e papel não mudam. */
export async function issueStepUpAccess(app: FastifyInstance, request: FastifyRequest, authenticationMethods: string[]) {
  const actor = requireAuthentication(request);
  const context = request.authContext;
  if (!context?.sessionId) throw new PasskeyError('PASSKEY_SESSION_REQUIRED', 'A sessão atual não pode ser reforçada.', 409);
  const session = await app.sessions.getSessionById(context.sessionId);
  if (!session || session.status !== 'active' || session.userId !== actor.id || session.tenantId !== context.tenantId) {
    throw new PasskeyError('PASSKEY_SESSION_INVALID', 'A sessão atual não pode ser reforçada.', 409);
  }
  const now = new Date();
  const accessToken = await new JwtTokenIssuer(createJwtAuthConfig(app.config)).issueAccessToken({
    session: { ...session, tenantId: context.tenantId, companyIds: [...context.companyIds], role: context.role },
    // O papel é o do vínculo hoje; se ele mudou desde o login, o token novo já sai coerente com o atual.
    allowedRoles: [...new Set([context.role, ...context.allowedRoles])],
    issuedAt: now,
    authenticationMethods,
    authenticatedAt: now,
  });
  if (authenticationMethods.includes('webauthn')) {
    await app.authSessionAudit.record({
      action: 'passkey_authenticated', status: 'success', userId: actor.id, tenantId: context.tenantId,
      ...(context.companyIds[0] ? { companyId: context.companyIds[0] } : {}),
      sessionId: session.id, requestId: request.id, ...requestAuditMetadata(request),
    });
  }
  return {
    accessToken,
    sessionId: session.id,
    expiresAt: new SessionPolicy().accessTokenExpiresAt(now).toISOString(),
    authenticationMethods,
    authenticatedAt: now.toISOString(),
  };
}

export function requestSessionMetadata(request: FastifyRequest) {
  return sessionMetadataFromRequest({
    ip: request.ip,
    ...(typeof request.headers['user-agent'] === 'string' ? { userAgent: request.headers['user-agent'] } : {}),
  });
}

/** O endereço em que a chave de acesso está sendo usada: exatamente o do site ou o da Administração Master. */
export function passkeyOriginOf(app: FastifyInstance, request: FastifyRequest): string {
  return app.passkeys.originFor(request.headers.origin, app.config.get('NODE_ENV') === 'production');
}

/** Aparelho e navegador de quem faz o pedido ("Celular · Chrome · Android"), para o aviso por e-mail. */
export function requestDevice(request: FastifyRequest): { device?: string } {
  const device = requestSessionMetadata(request).deviceName;
  return device ? { device } : {};
}

export function requestAuditMetadata(request: FastifyRequest) {
  const metadata = requestSessionMetadata(request);
  return {
    ...(metadata.ipHash ? { ipHash: metadata.ipHash } : {}),
    ...(metadata.userAgentHash ? { userAgentHash: metadata.userAgentHash } : {}),
  };
}

/** Mensagens já escritas para o usuário; nenhum código, segredo ou desafio vai junto. */
export function publicTotpError(error: unknown): unknown {
  if (!(error instanceof TotpError)) return error;
  if (error.code === 'TOTP_UNAVAILABLE') {
    return new PublicAuthError('TOTP_UNAVAILABLE', error.message, 503, {}, {
      expose: true,
      responseHeaders: { 'Retry-After': '30' },
    });
  }
  if (error.code === 'TOTP_LOCKED') {
    const retryAfter = Number(error.details.retryAfterSeconds ?? 900);
    return new PublicAuthError('TOTP_LOCKED', error.message, 429, { retryAfterSeconds: retryAfter }, {
      responseHeaders: { 'Retry-After': String(retryAfter) },
    });
  }
  if (error.code === 'TOTP_CODE_INVALID' && typeof error.details.remainingAttempts === 'number') {
    return new PublicAuthError(error.code, error.message, undefined, { remainingAttempts: error.details.remainingAttempts });
  }
  return new PublicAuthError(error.code, error.message);
}
