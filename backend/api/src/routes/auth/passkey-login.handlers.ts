import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';

import {
  accountChangesFor,
  Argon2PasswordVerifier,
  AuthenticateUserUseCase,
  PasskeyError,
} from '../../auth/index.js';
import { totpServiceFor } from '../../auth/totp/index.js';
import { successResponse } from '../../core/responses.js';
import { assertAllowedAuthOrigin } from '../../security/index.js';
import {
  assertPasswordWithinLimit,
  identityOptions,
  passkeyOriginOf,
  publicTotpError,
  requestAuditMetadata,
  requestSessionMetadata,
} from './identity-confirmation.js';
import { PublicAuthError } from './public-auth.errors.js';
import {
  createPublicLoginAuthProvider,
  executeLogin,
  finishLogin,
  loginChallengeContext,
  publicLoginError,
} from './public-auth.handlers.js';
import {
  passkeyAfterPasswordSchema,
  passkeyLoginPasswordSchema,
  passkeyLoginTenantSchema,
  passkeyLoginVerifySchema,
  passkeyPasswordFirstSchema,
} from './public-auth.schemas.js';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import type { LoginResult } from '../../auth/index.js';
import type { OpenLoginChallenge } from '../../auth/totp/index.js';
import type { SuccessResponse } from '../../core/responses.js';
import type { User } from '../../users/index.js';
import type { PublicAuthLoginResult } from './public-auth.handlers.js';

/*
 * Entrada com chave de acesso. A chave que conferiu a pessoa (biometria ou PIN) entra sozinha. A que não conferiu prova
 * só a posse: falta o segundo fator ou a senha. Os passos seguintes (empresa, código, senha) usam o mesmo desafio de
 * login da verificação em duas etapas: 5 minutos, 5 erros, uso único.
 *
 * Chave que o aparelho não acha sozinho: a pessoa prova a senha primeiro e só então recebe a lista das chaves dela.
 */
type SecondStepMethod = 'totp' | 'recovery_code' | 'password';
export type PasskeyLoginPendingResult = {
  status: 'totp_required' | 'password_required';
  challengeId: string;
  expiresAt: string;
  methods: SecondStepMethod[];
};
type PasskeyLoginResponse = SuccessResponse<PublicAuthLoginResult | PasskeyLoginPendingResult>;

type PasskeyStep = NonNullable<OpenLoginChallenge['context']['passkey']>['awaiting'];

type ProvenPasskey = {
  user: User;
  passkey: { id: string; userVerified: boolean };
  /** Marca da senha quando a chave foi conferida: se a conta mudar até a sessão nascer, a sessão não vale. */
  credential: string;
};

/** Toda recusa da entrada sai depois deste tempo, exista a conta ou não: o relógio não conta o que a resposta esconde. */
const REFUSAL_FLOOR_MS = 300;

/** `POST /api/auth/passkeys/authentication/verify`. */
export async function handlePasskeyLogin(request: FastifyRequest, app: FastifyInstance, reply: FastifyReply): Promise<PasskeyLoginResponse> {
  assertAllowedAuthOrigin(request, app.config);
  const body = passkeyLoginVerifySchema.parse(request.body);
  const origin = passkeyOriginOf(app, request);
  const floor = wait(REFUSAL_FLOOR_MS);
  const proven = await provePasskey(request, app, body, origin).catch(async (error: unknown) => {
    await floor;
    throw error;
  });
  const { user, passkey, credential } = proven;
  const result = await resolveAccess(request, app, proven, body);
  if (!result.success) {
    if (result.code !== 'LOGIN_TENANT_SELECTION_REQUIRED' || !result.selectableTenants?.length) throw publicLoginError(result);
    const challenge = await startChallenge(app, user.id, {
      method: 'passkey',
      user: { userId: user.id, name: user.profile.displayName ?? user.id, status: user.status },
      // Ainda sem empresa: o segundo passo resolve tudo de novo, com a que a pessoa escolher.
      tenantId: '', companyIds: [], allowedBusinessUnitIds: [], role: 'viewer', allowedRoles: [], effectiveRole: 'viewer',
      metadata: requestSessionMetadata(request),
      credential,
      passkey: { ...passkey, awaiting: 'tenant' },
    });
    throw new PublicAuthError('LOGIN_TENANT_SELECTION_REQUIRED', 'Selecione a empresa para continuar.', 409, {
      tenants: result.selectableTenants, ...challenge,
    });
  }
  return enter(request, app, reply, proven, result);
}

async function provePasskey(request: FastifyRequest, app: FastifyInstance, body: { email: string; response?: unknown }, origin: string): Promise<ProvenPasskey> {
  const found = await app.users.getUserByEmail(body.email);
  const user = found?.status === 'active' ? found : undefined;
  const credential = user ? await accountChangesFor(app).credentialMark(user.id) : 'none';
  try {
    const passkey = await app.passkeys.verifyLogin(user, body.response as AuthenticationResponseJSON, origin);
    if (!user) throw passkeyRefused();
    return { user, passkey, credential };
  } catch (error) {
    if (!user) throw error;
    return refusedFor(request, app, user, error);
  }
}

async function refusedFor(request: FastifyRequest, app: FastifyInstance, user: User, error: unknown): Promise<never> {
  await app.authSessionAudit.record({
    action: 'passkey_authentication_failed',
    status: 'denied',
    userId: user.id,
    requestId: request.id,
    reasonCode: 'PASSKEY_AUTHENTICATION_INVALID',
    ...requestAuditMetadata(request),
  });
  throw error;
}

/** `POST /api/auth/passkeys/authentication/tenant`: a empresa escolhida, sem pedir a chave outra vez. */
export async function handlePasskeyLoginTenant(request: FastifyRequest, app: FastifyInstance, reply: FastifyReply): Promise<PasskeyLoginResponse> {
  assertAllowedAuthOrigin(request, app.config);
  const body = passkeyLoginTenantSchema.parse(request.body);
  const { challenge, proven } = await openPasskeyChallenge(app, body.challengeId, 'tenant');
  const result = await resolveAccess(request, app, proven, body);
  if (!result.success) {
    await totp(totpServiceFor(app).failChallenge(challenge));
    throw new PublicAuthError('LOGIN_PASSWORD_INVALID', 'Não foi possível entrar nesta empresa. Escolha outra ou entre de novo.');
  }
  await totp(totpServiceFor(app).takeChallenge(challenge));
  return enter(request, app, reply, proven, result);
}

/** `POST /api/auth/passkeys/authentication/password`: a senha completa a chave que não conferiu a pessoa. */
export async function handlePasskeyLoginPassword(request: FastifyRequest, app: FastifyInstance, reply: FastifyReply): Promise<SuccessResponse<PublicAuthLoginResult>> {
  assertAllowedAuthOrigin(request, app.config);
  const body = passkeyLoginPasswordSchema.parse(request.body);
  const { challenge, proven } = await openPasskeyChallenge(app, body.challengeId, 'proof');
  try {
    await assertPasswordWithinLimit(app, proven.user, body.password);
  } catch (error) {
    if (!(error instanceof PublicAuthError) || error.code !== 'AUTH_PASSWORD_CURRENT_INVALID') throw error;
    const remainingAttempts = await totp(totpServiceFor(app).failChallenge(challenge));
    throw new PublicAuthError(error.code, 'A senha não confere.', undefined, { remainingAttempts });
  }
  await totp(totpServiceFor(app).takeChallenge(challenge));
  return finishLogin(request, app, reply, challenge.context, { authenticationMethods: ['hwk', 'pwd'], secondFactor: 'password' });
}

/** `POST /api/auth/passkeys/authentication/password-first/options`: a senha, com as recusas e os limites do login; depois, a lista de chaves. */
export async function handlePasskeyPasswordFirst(request: FastifyRequest, app: FastifyInstance) {
  assertAllowedAuthOrigin(request, app.config);
  const { email, password, tenantSlug, companySlug } = passkeyPasswordFirstSchema.parse(request.body);
  const origin = passkeyOriginOf(app, request);
  const result = await executeLogin(app, new AuthenticateUserUseCase({
    users: app.users,
    credentials: app.credentials,
    passwordVerifier: new Argon2PasswordVerifier(),
    membership: app.membership,
    attempts: app.authAttempts,
    authProvider: createPublicLoginAuthProvider(app),
    // Falta a chave: nenhuma sessão nasce só com a senha neste caminho.
    secondFactor: { isRequired: async () => true },
  }), { email, password, ...(tenantSlug ? { tenantSlug } : {}), ...(companySlug ? { companySlug } : {}) }, { sessionMetadata: requestSessionMetadata(request) });
  if (!result.success) throw publicLoginError(result);
  const user = await app.users.getUserById(result.user.userId);
  if (!user || (await app.passkeys.listActive(user.id)).length === 0) throw new PasskeyError('PASSKEY_NOT_FOUND', 'Esta conta não tem chave de acesso ativa.', 404);
  const challenge = await startChallenge(app, user.id, { ...loginChallengeContext(result, 'passkey'), passkey: { id: '', userVerified: false, awaiting: 'key' } });
  const { id } = await openLogin(app, challenge.challengeId, 'key');
  return successResponse({ ...challenge, options: await app.passkeys.loginOptionsAfterPassword({ user, requestId: id, origin }) }, request.id);
}

/** `POST /api/auth/passkeys/authentication/password-first/verify`: a chave completa a senha já conferida. */
export async function handlePasskeyAfterPassword(request: FastifyRequest, app: FastifyInstance, reply: FastifyReply): Promise<SuccessResponse<PublicAuthLoginResult>> {
  assertAllowedAuthOrigin(request, app.config);
  const body = passkeyAfterPasswordSchema.parse(request.body);
  const { challenge, proven: { user } } = await openPasskeyChallenge(app, body.challengeId, 'key');
  const passkey = await app.passkeys.verifyLoginAfterPassword({ user, requestId: challenge.id, origin: passkeyOriginOf(app, request) }, body.response as AuthenticationResponseJSON)
    .catch((error: unknown) => refusedFor(request, app, user, error));
  await totp(totpServiceFor(app).takeChallenge(challenge));
  return finishLogin(request, app, reply, { ...challenge.context, passkey: { ...passkey, awaiting: 'proof' } }, passkey.userVerified
    ? { authenticationMethods: ['webauthn'], secondFactor: 'password' }
    : { authenticationMethods: ['hwk', 'pwd'], secondFactor: 'password' });
}

/** Mesma escolha de empresa e os mesmos vínculos do login por senha. A sessão nunca nasce aqui. */
async function resolveAccess(
  request: FastifyRequest,
  app: FastifyInstance,
  { user, passkey }: ProvenPasskey,
  scope: { tenantSlug?: string | undefined; companySlug?: string | undefined },
): Promise<LoginResult> {
  return executeLogin(app, new AuthenticateUserUseCase({
    users: app.users,
    membership: app.membership,
    // Assinatura não se adivinha: os erros de senha de outra pessoa não fecham a entrada pela chave.
    attempts: {
      recordAttempt: (input) => app.authAttempts.recordAttempt(input),
      // A chave que não conferiu a pessoa ainda não entrou: não zera os erros de senha.
      markSuccess: async (input) => { if (passkey.userVerified) await app.authAttempts.markSuccess(input); },
      countRecentFailures: async () => 0,
    },
    authProvider: createPublicLoginAuthProvider(app),
    secondFactor: { isRequired: async () => true },
  }), {
    email: user.email,
    // Preenche o campo que o caso de uso exige; sem `credentials`, nenhuma senha é conferida aqui.
    password: randomUUID(),
    ...(scope.tenantSlug ? { tenantSlug: scope.tenantSlug } : {}),
    ...(scope.companySlug ? { companySlug: scope.companySlug } : {}),
  }, { sessionMetadata: requestSessionMetadata(request) });
}

async function enter(
  request: FastifyRequest,
  app: FastifyInstance,
  reply: FastifyReply,
  { user, passkey, credential }: ProvenPasskey,
  result: Extract<LoginResult, { success: true }>,
): Promise<PasskeyLoginResponse> {
  const context = { ...loginChallengeContext(result, 'passkey', credential), passkey: { ...passkey, awaiting: 'proof' as const } };
  if (passkey.userVerified) return finishLogin(request, app, reply, context, { authenticationMethods: ['webauthn'] });

  const [options, account] = await Promise.all([identityOptions(app, user.id), app.credentials.getByUserId(user.id)]);
  const codes = options.methods.filter((method) => method !== 'passkey');
  const methods: SecondStepMethod[] = [...codes, ...(account?.status === 'active' ? ['password' as const] : [])];
  if (methods.length === 0) throw passkeyVerificationRequired();
  const challenge = await startChallenge(app, user.id, context);
  return successResponse({ status: codes.length > 0 ? 'totp_required' : 'password_required', ...challenge, methods }, request.id);
}

async function openPasskeyChallenge(app: FastifyInstance, challengeId: string, awaiting: PasskeyStep): Promise<{ challenge: OpenLoginChallenge; proven: ProvenPasskey }> {
  const challenge = await openLogin(app, challengeId, awaiting);
  const { passkey } = challenge.context;
  const user = await app.users.getUserById(challenge.userId);
  if (!passkey || user?.status !== 'active') throw loginExpired();
  return { challenge, proven: { user, passkey: { id: passkey.id, userVerified: passkey.userVerified }, credential: challenge.context.credential ?? 'none' } };
}

async function openLogin(app: FastifyInstance, challengeId: string, awaiting: PasskeyStep): Promise<OpenLoginChallenge> {
  const challenge = await totp(totpServiceFor(app).openChallenge(challengeId));
  if (challenge?.context.passkey?.awaiting !== awaiting) throw loginExpired();
  return challenge;
}

const loginExpired = () => new PublicAuthError('TOTP_CHALLENGE_INVALID', 'Este login expirou. Entre de novo.');

const startChallenge = (app: FastifyInstance, userId: string, context: OpenLoginChallenge['context']) => totp(totpServiceFor(app).startChallenge(userId, context));

async function totp<T>(work: Promise<T>): Promise<T> {
  return work.catch((error: unknown) => { throw publicTotpError(error); });
}

export function passkeyRefused(): PasskeyError {
  return new PasskeyError('PASSKEY_AUTHENTICATION_INVALID', 'Não foi possível entrar com esta chave de acesso.', 401);
}

export function passkeyVerificationRequired(): PasskeyError {
  return new PasskeyError(
    'PASSKEY_VERIFICATION_REQUIRED',
    'Esta chave de acesso não confirma quem você é (sem biometria nem PIN). Use outra forma.',
    403,
  );
}
