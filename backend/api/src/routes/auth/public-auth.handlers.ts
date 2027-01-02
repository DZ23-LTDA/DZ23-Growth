import {
  AuthenticateUserUseCase,
  Argon2PasswordVerifier,
  breachedPasswordCheckerFor,
  checkNewPassword,
  JwtTokenIssuer,
  clearAuthRefreshCookie,
  hashAuthAttemptValue,
  hashSessionToken,
  readAuthRefreshCookie,
  setAuthRefreshCookie,
  sessionMetadataFromRequest,
  googleAuthIdentities,
  verifyGoogleIdToken,
  GoogleIdentityError,
  AuthAttemptsUnavailableError,
  CompanySwitchConflictError,
  CompanySwitchIssueError,
  reissueSessionForCompany,
  resolveCompanySwitchTarget,
  issueLoginSession,
  keepSessionIf,
  accountChangesFor,
  AccountChangeRejected,
  type SuspendedApiKey,
} from '../../auth/index.js';
import { draftKeyOf } from '../../auth/sessions/draft-key.js';
import { TotpError, totpServiceFor, totpServiceWithin } from '../../auth/totp/index.js';
import { randomUUID } from 'node:crypto';
import {
  eq,
  sql,
} from 'drizzle-orm';
import { successResponse } from '../../core/responses.js';
import { assertAllowedAuthOrigin, requireAuthentication } from '../../security/index.js';
import { createTenantContext } from '../../tenant/index.js';
import { createJwtAuthConfig } from '../../security/index.js';
import { COMPANY_ROLE_PERMISSIONS, membershipRoleToActorRole } from '../../security/rbac/index.js';
import { ACCESS_CHECK_UNAVAILABLE_MESSAGE, PublicAuthError, authTemporarilyUnavailableError } from './public-auth.errors.js';
import {
  assertCurrentPassword,
  enteredRecently,
  identityConfirmedUntil,
  identityOptions,
  assertPasswordWithinLimit,
  issueStepUpAccess,
  publicTotpError,
  reauthenticationFor,
  requestDevice,
  requireExistingMethodConfirmation,
  requireMethodChangeConfirmation,
} from './identity-confirmation.js';
import {
  publicAuthLoginSchema,
  publicAuthLoginTotpSchema,
  publicAuthTotpCodeSchema,
  publicAuthTotpDisableSchema,
  publicAuthTotpSetupSchema,
  publicGoogleAuthSchema,
  publicAuthLogoutSchema,
  publicAuthPasswordResetConfirmSchema,
  publicAuthPasswordChangeSchema,
  publicAuthPasswordResetRequestSchema,
  publicAuthRegisterSchema,
  publicAuthRefreshSchema,
  publicAuthSessionParamsSchema,
  publicAuthSessionRenameSchema,
  publicAuthSessionCompanySchema,
  publicSecondFactorRequestSchema,
  stepUpPasswordSchema,
  publicClaimAcceptSchema,
  publicClaimTokenParamsSchema,
  publicTeamInvitationAcceptSchema,
  publicTeamInvitationTokenParamsSchema,
} from './public-auth.schemas.js';

import { effectiveMembershipRole } from '../../membership/context/effective-role.js';
import { rolesFromMembership } from '../../access-control/access.service.js';
import { provesSecondFactor } from '../../auth/second-factor-policy/second-factor-policy.service.js';
import { secondFactorStateOf } from '../../plugins/second-factor-gate.js';
import { AuditWriteError, auditSinkOf, recordAuditMaybeInForeignTransaction } from '../../audit-trail/audit-writer.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { SuccessResponse } from '../../core/responses.js';
import type {
  AuthProvider,
  AuthSession,
  AuthSessionAuditAction,
  CompanySwitchPorts,
  LoginResult,
  SecondFactorGate,
  OwnSecondFactorRequest,
  SecondFactorRequestOrigin,
  SecurityNoticeEvent,
  TokenPair,
} from '../../auth/index.js';
import type { SecondFactorState } from '../../auth/second-factor-policy/second-factor-policy.service.js';
import type { TotpAudit, TotpLoginContext, TotpStatus } from '../../auth/totp/index.js';
import type { IdentityOptions, IdentityReauthentication } from './identity-confirmation.js';
import type { AuditActorKind } from '../../audit-trail/index.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { MembershipContext } from '../../membership/index.js';
import type { EffectiveAccess } from '../../access-control/access.types.js';
import type { PublicAuthErrorCode } from './public-auth.errors.js';
import type { PublicTeamInvitationAcceptBody } from './public-auth.schemas.js';
import type { z } from 'zod';
import type { Permission } from '../../security/index.js';
import type { User } from '../../users/index.js';

export type PublicAuthLoginResult = {
  accessToken: string;
  expiresAt: string;
  sessionId: string;
  user: {
    userId: string;
    name: string;
    status: string;
  };
  tenant: {
    tenantId: string;
  };
  companies: Array<{
    companyId: string;
  }>;
  permissions: Permission[];
  effectiveRole: string;
  onboardingRequired: boolean;
  nextRoute: '/onboarding' | null;
};

/** F1-E3: senha (ou Google) certa de quem tem TOTP: nenhuma sessão, só o desafio. */
export type PublicAuthTotpRequiredResult = {
  status: 'totp_required';
  challengeId: string;
  expiresAt: string;
};

export type PublicAuthRefreshResult = {
  accessToken: string;
  expiresAt: string;
  sessionId: string;
  onboardingRequired: boolean;
  nextRoute: '/onboarding' | null;
};

export type PublicGoogleAuthConfigResult = {
  enabled: boolean;
  clientId?: string;
};

function googleAuthClientId(app: FastifyInstance): string | undefined {
  return app.config.get('GOOGLE_AUTH_CLIENT_ID') ?? app.config.get('GOOGLE_CLIENT_ID');
}

export async function handlePublicGoogleAuthConfig(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PublicGoogleAuthConfigResult>> {
  const clientId = googleAuthClientId(app);
  return successResponse({ enabled: Boolean(clientId), ...(clientId ? { clientId } : {}) }, request.id);
}

export async function handlePublicGoogleAuth(
  request: FastifyRequest,
  app: FastifyInstance,
  reply: FastifyReply,
): Promise<SuccessResponse<PublicAuthLoginResult | PublicAuthTotpRequiredResult>> {
  assertAllowedAuthOrigin(request, app.config);
  const authenticated = await authenticateGoogleCredential(request, app);
  if ('totpRequired' in authenticated) return successResponse(authenticated.totpRequired, request.id);
  setAuthRefreshCookie(reply, app.config, authenticated.session.refreshToken);
  return successResponse(
    toPublicLoginResult(authenticated.result, authenticated.session, authenticated.onboarding),
    request.id,
  );
}

type PublicGoogleSignIn = {
  result: Extract<LoginResult, { success: true }>;
  session: TokenPair;
  onboarding: { onboardingRequired: boolean; nextRoute: '/onboarding' | null };
} | { totpRequired: PublicAuthTotpRequiredResult };

async function authenticateGoogleCredential(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<PublicGoogleSignIn> {
  const { credential, invitationToken } = publicGoogleAuthSchema.parse(request.body);
  const clientId = googleAuthClientId(app);
  if (!clientId) throw new PublicAuthError('GOOGLE_AUTH_NOT_CONFIGURED', 'Entrar com Google não está configurado.');

  let identity;
  try {
    identity = await verifyGoogleIdToken(credential, clientId);
  } catch (error) {
    if (error instanceof GoogleIdentityError) {
      throw new PublicAuthError(error.code as PublicAuthErrorCode, error.message);
    }
    request.log.error({ event: 'auth_google_unavailable', err: error }, 'não foi possível conferir o token com o Google');
    throw authTemporarilyUnavailableError();
  }

  return withLoginAvailable(app, () => signInWithGoogleIdentity(request, app, identity, invitationToken));
}

async function signInWithGoogleIdentity(
  request: FastifyRequest,
  app: FastifyInstance,
  identity: Awaited<ReturnType<typeof verifyGoogleIdToken>>,
  invitationToken: string | undefined,
): Promise<PublicGoogleSignIn> {
  const linkedRows = await app.database.withFederatedSubject(identity.subject, (database) =>
    database.select().from(googleAuthIdentities)
      .where(eq(googleAuthIdentities.subject, identity.subject)).limit(1).execute(),
  );
  const linked = linkedRows[0];
  let user = await app.users.getUserByEmail(identity.email);

  if (linked) {
    const linkedUser = await app.users.getUserById(linked.userId);
    if (!linkedUser || linkedUser.email !== identity.email || (user && user.id !== linked.userId)) {
      throw new PublicAuthError('GOOGLE_IDENTITY_CONFLICT', 'Esta identidade Google já está vinculada a outra conta.');
    }
    user = linkedUser;
  }

  if (!user) {
    throw new PublicAuthError(
      'OAUTH_REGISTRATION_DISABLED',
      'Esta conta ainda não possui acesso ao DZ23. Solicite um convite ao administrador.',
    );
  }

  // O Google confirmou o e-mail: ativa a conta pendente e derruba o que foi criado antes dessa confirmação.
  if (user.status === 'pending' || user.status === 'active') {
    user = await accountChangesFor(app).confirmEmailOwnership(user.id).catch((error: unknown) => {
      if (!(error instanceof AccountChangeRejected)) throw error;
      throw new PublicAuthError('AUTH_EMAIL_PROOF_REQUIRED', 'Para sua segurança, confirme o e-mail da conta: toque em Esqueci minha senha e crie uma senha pelo link que enviarmos. Depois, ative a proteção da conta.');
    });
  }

  if (!user || user.status !== 'active') {
    throw new PublicAuthError('LOGIN_USER_INACTIVE', 'A conta vinculada não está ativa.');
  }

  const confirmed = await app.database.withFederatedSubject(identity.subject, async (database) => {
    await database.insert(googleAuthIdentities).values({
      id: randomUUID(),
      userId: user.id,
      subject: identity.subject,
      email: identity.email,
      lastLoginAt: new Date(),
    }).onConflictDoNothing().execute();
    const confirmedRows = await database.select().from(googleAuthIdentities)
      .where(eq(googleAuthIdentities.subject, identity.subject)).limit(1).execute();
    const value = confirmedRows[0];
    if (value?.userId === user.id && value.email === identity.email) {
      await database.update(googleAuthIdentities).set({ lastLoginAt: new Date() })
        .where(eq(googleAuthIdentities.id, value.id)).execute();
    }
    return value;
  });
  if (!confirmed || confirmed.userId !== user.id || confirmed.email !== identity.email) {
    throw new PublicAuthError('GOOGLE_IDENTITY_CONFLICT', 'Não foi possível vincular esta identidade Google com segurança.');
  }
  if (!linked) {
    // O vínculo já está gravado: sem o aviso, a entrada segue e a falha fica no registro.
    await accountChangesFor(app).noticeGoogleLinked(user.id, requestDevice(request).device).catch((error: unknown) => {
      request.log.error({ event: 'auth_google_linked_notice_failed', err: error, userId: user!.id }, 'aviso do vínculo com o Google não entrou na fila');
    });
  }

  const credentialMark = await accountChangesFor(app).credentialMark(user.id);
  const result = await executeLogin(app, new AuthenticateUserUseCase({
    analytics: app.analytics,
    users: app.users,
    membership: app.membership,
    attempts: app.authAttempts,
    sessionRepository: app.sessions,
    tokenIssuer: new JwtTokenIssuer(createJwtAuthConfig(app.config)),
    authProvider: createPublicLoginAuthProvider(app, invitationToken),
    secondFactor: totpSecondFactorGate(app),
  }), { email: identity.email, password: 'google-federated-login-validation' }, {
    sessionMetadata: sessionMetadataFromRequest({
      ip: request.ip,
      ...(typeof request.headers['user-agent'] === 'string' ? { userAgent: request.headers['user-agent'] } : {}),
    }),
  });
  if (!result.success) throw publicLoginError(result);
  const totpRequired = await startTotpChallengeIfRequired(app, result, 'google', credentialMark);
  if (totpRequired) return { totpRequired };
  if (!result.session.issued) throw new PublicAuthError('LOGIN_TOKEN_ISSUE_FAILED', 'Login token issue failed.');
  const session = result.session;
  const onboarding = await finishLoginOrRevoke(app, session.sessionId, async () => {
    await assertCredentialUnchanged(app, { userId: user.id, sessionId: session.sessionId, credential: credentialMark });
    await auditLoginOrRevoke(request, app, loginAuditInput(result, session.sessionId, 'google'));
    return resolveProfileOnboarding(app, {
      tenantId: result.membership.tenantId,
      companyIds: result.membership.companyIds,
      effectiveRole: result.membership.effectiveRole,
    });
  });
  return { result, session, onboarding };
}

export type PublicAuthLogoutResult = {
  loggedOut: true;
  revokedAllDevices: boolean;
};

export type PublicAuthMeResult = {
  user: {
    userId: string;
    name: string;
    status: string;
  };
  tenant: {
    tenantId: string;
  };
  /** F1-E1: empresas com vínculo ativo em TODOS os inquilinos do usuário (seletor de empresa). */
  companies: PublicAuthCompanySummary[];
  /** F1-E1: empresa em que a sessão atual está (a que o servidor usa por padrão). */
  activeCompanyId: string | null;
  /**
   * F1-C4: empresa da sessão com o ramo (company_settings, F1-A4); null sem empresa na sessão.
   * F3-FIX11: `menuPinned` = itens que a EMPRESA fixou no menu (ids de módulo, na ordem), para todo membro — inclusive quem
   * não tem settings.view (o menu é igual para a empresa inteira). Gravar continua por PATCH das configurações (settings.edit).
   */
  company: { companyId: string; businessBranch: string | null; menuPinned: string[] } | null;
  /** F1-C4: acesso efetivo na empresa da sessão, o mesmo que o servidor aplica; null sem empresa. */
  access: EffectiveAccess | null;
  memberships: {
    tenantRole: string;
    companyRole?: string;
    status: string;
    roles: string[];
  };
  permissions: Permission[];
  effectiveRole: string;
  currentSession: PublicAuthSessionSummary;
  onboardingRequired: boolean;
  nextRoute: '/onboarding' | null;
};

export type PublicAuthCompanySummary = {
  id: string;
  /** Mesmo valor de `id`; mantido para quem já lia `companyId` no /me. */
  companyId: string;
  tenantId: string;
  name?: string;
  slug?: string;
  createdAt?: string;
  status?: string;
  /** Ramo da empresa (company_settings, F1-A4); null quando ainda não foi definido. */
  businessBranch: string | null;
  role: string;
  /** Nome do perfil de acesso do usuário nesta empresa (F1-C4); null se não deu para ler. */
  profileName: string | null;
};

export type PublicAuthSessionCompanyResult = PublicAuthMeResult & {
  accessToken: string;
  expiresAt: string;
  sessionId: string;
};

export type PublicAuthSessionSummary = {
  sessionId: string;
  current: boolean;
  status: string;
  createdAt: string;
  expiresAt: string;
  lastUsedAt?: string;
  deviceLabel?: string;
  ipHint?: string;
  userAgentHint?: string;
};

export type PublicAuthSessionRenameResult = {
  session: PublicAuthSessionSummary;
};

export type PublicAuthSessionRevokeResult = {
  revoked: true;
  sessionId: string;
  current: boolean;
};

export type PublicAuthOtherSessionsRevokeResult = {
  revoked: true;
  revokedCount: number;
  preservedSessionId: string;
};

export type PublicAuthSecurityEventSummary = {
  id: string;
  action: AuthSessionAuditAction;
  status: 'success' | 'failed' | 'denied';
  createdAt: string;
  reasonCode?: string;
  deviceHint?: string;
};

export type PublicAuthPasswordChangeResult = {
  passwordChanged: true;
  revokedOtherSessions: number;
  preservedSessionId: string;
  suspendedApiKeys: SuspendedApiKey[];
};

/** SEG-13: as chaves de API ligadas que a própria pessoa criou, para ela escolher quais desligam com a troca da senha. Nunca o segredo. */
export async function handlePublicAuthOwnApiKeys(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<Array<{ id: string; name: string; maskedToken: string; lastUsedAt?: string }>>> {
  const actor = requireAuthentication(request);
  if (!request.authContext?.sessionId) throw new PublicAuthError('AUTH_SESSION_NOT_FOUND', 'Authenticated session was not found.');
  const keys = await app.developerApiKeys.listActiveCreatedBy(actor.id);
  return successResponse(keys.map(({ id, name, maskedToken, lastUsedAt }) => ({
    id, name, maskedToken, ...(lastUsedAt ? { lastUsedAt: lastUsedAt.toISOString() } : {}),
  })), request.id);
}

export async function handlePublicPasswordChange(
  request: FastifyRequest,
  app: FastifyInstance,
  reply: FastifyReply,
): Promise<SuccessResponse<PublicAuthPasswordChangeResult>> {
  requireAuthentication(request);
  const body = publicAuthPasswordChangeSchema.parse(request.body);
  const actor = request.actor;
  const authContext = request.authContext;
  const userContext = request.userContext;
  if (!actor || !authContext?.sessionId || !userContext) {
    throw new PublicAuthError('AUTH_SESSION_NOT_FOUND', 'Authenticated session was not found.');
  }
  if (body.currentPassword === body.newPassword) {
    throw new PublicAuthError('AUTH_PASSWORD_REUSE_DENIED', 'A nova senha deve ser diferente da senha atual.');
  }

  await requireExistingMethodConfirmation(app, request);
  const passwordVerifier = new Argon2PasswordVerifier();
  const verification = await app.credentials.verifyPassword({
    userId: actor.id,
    password: body.currentPassword,
    passwordVerifier,
  });
  if (!verification.valid) {
    if (verification.code === 'CREDENTIALS_UNAVAILABLE') {
      throw new PublicAuthError('CREDENTIALS_UNAVAILABLE', 'Credentials are unavailable.');
    }
    throw new PublicAuthError('AUTH_PASSWORD_CURRENT_INVALID', 'A senha atual não confere.');
  }

  const user = await app.users.getUserById(actor.id);
  if (!user) {
    throw new PublicAuthError('AUTH_SESSION_NOT_FOUND', 'Authenticated user was not found.');
  }
  const policy = await checkNewPassword(breachedPasswordCheckerFor(app), {
    password: body.newPassword,
    email: user.email,
    userName: user.profile.displayName ?? user.email,
  });
  if (!policy.allowed) {
    throw new PublicAuthError(policy.code, policy.message);
  }

  const session = await app.sessions.getSessionById(authContext.sessionId);
  if (session?.status !== 'active' || session.userId !== actor.id) {
    throw new PublicAuthError('AUTH_SESSION_NOT_FOUND', 'Authenticated session was not found.');
  }
  // Mesmo papel do token atual: a troca de senha renova a sessão, não muda o acesso.
  const renewed = await new JwtTokenIssuer(createJwtAuthConfig(app.config)).issueTokenPair({
    session,
    allowedRoles: [session.role],
  });
  if (!renewed.success) {
    throw new PublicAuthError('LOGIN_TOKEN_ISSUE_FAILED', 'Login token issue failed.');
  }

  const passwordHash = await passwordVerifier.hashPassword(body.newPassword);
  let revoked;
  try {
    revoked = await accountChangesFor(app).changePassword({
      userId: actor.id,
      passwordHash,
      verifiedPasswordVersion: verification.credential.passwordVersion,
      session: { id: session.id, refreshTokenHash: hashSessionToken(renewed.tokens.refreshToken) },
      keepApiKeyIds: body.keepApiKeyIds,
    });
  } catch (error) {
    if (!(error instanceof AccountChangeRejected)) throw error;
    if (error.reason === 'session_ended') {
      throw new PublicAuthError('AUTH_SESSION_NOT_FOUND', 'Authenticated session was not found.');
    }
    throw new PublicAuthError('AUTH_PASSWORD_CURRENT_INVALID', 'A senha atual não confere.');
  }
  setAuthRefreshCookie(reply, app.config, renewed.tokens.refreshToken);

  return successResponse({
    passwordChanged: true,
    revokedOtherSessions: revoked.revokedCount,
    preservedSessionId: session.id,
    suspendedApiKeys: revoked.suspendedApiKeys,
  }, request.id);
}

export type PublicAccountFlowAcceptedResult = {
  accepted: true;
  message?: string;
  ttlSeconds?: number;
  delivery?: string;
};

export type PublicAccountFlowOkResult = Record<string, unknown>;

export async function handlePublicAuthRegister(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PublicAccountFlowOkResult>> {
  const body = publicAuthRegisterSchema.parse(request.body);
  const result = await withAttemptsAvailable(() => app.accountFlows.register(body, accountFlowServices(app)));

  if (!result.ok) {
    throwPublicAccountFlowError(result.code, result.message);
  }

  const { created, ...answer } = result;
  if (created) {
    // A conta existe: credencial gravada e e-mail reservado. Ainda não há tenant
    // nesta etapa, então o evento entra só com o usuário.
    app.analytics.capture({
      name: 'signup_completed',
      identity: { userId: result.user.userId },
      properties: { signup_method: 'password' },
      dedupeKey: `signup:${result.user.userId}`,
    });
  }

  return successResponse(answer, request.id);
}

export async function handlePublicPasswordResetRequest(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PublicAccountFlowAcceptedResult>> {
  const body = publicAuthPasswordResetRequestSchema.parse(request.body);
  const result = await withAttemptsAvailable(() => app.accountFlows.requestPasswordReset(body, accountFlowServices(app)));

  return successResponse(result, request.id);
}

export async function handlePublicPasswordResetConfirm(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PublicAccountFlowOkResult>> {
  const body = publicAuthPasswordResetConfirmSchema.parse(request.body);
  let result;
  try {
    result = await app.accountFlows.confirmPasswordReset(body, accountFlowServices(app), requestDevice(request).device);
  } catch (error) {
    throw publicTotpError(error);
  }

  if (!result.ok) {
    throwPublicAccountFlowError(result.code, result.message);
  }

  return successResponse(result, request.id);
}

/**
 * Quem não reconhece o segundo fator da própria conta: registra o pedido para a administração master e nada mais.
 * Exige o que a pessoa já provou: o desafio aberto pela senha ou pelo Google, ou o link de recuperação.
 */
export async function handlePublicSecondFactorRequest(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<{ accepted: true; waitUntil: string | null }>> {
  assertAllowedAuthOrigin(request, app.config);
  const body = publicSecondFactorRequestSchema.parse(request.body);
  let waitUntil: Date | undefined;
  try {
    const proof = await secondFactorRequestProof(app, body);
    if (!proof) throw new AccountChangeRejected('request_unavailable');
    waitUntil = await accountChangesFor(app).requestSecondFactorReview(proof);
  } catch (error) {
    if (!(error instanceof AccountChangeRejected)) throw publicTotpError(error);
    if (error.reason === 'request_recently_refused') {
      throw new PublicAuthError(
        'AUTH_SECOND_FACTOR_REQUEST_RECENT',
        'O último pedido foi recusado há menos de 24 horas. Espere esse prazo ou peça pelo link de recuperação enviado ao seu e-mail.',
      );
    }
    throw new PublicAuthError('AUTH_SECOND_FACTOR_REQUEST_INVALID', 'Este pedido não vale mais. Entre de novo ou abra um link de recuperação novo.');
  }
  request.log.info({ event: 'auth_second_factor_request_opened' }, 'pedido de revisão do segundo fator registrado');
  return successResponse({ accepted: true, waitUntil: waitUntil?.toISOString() ?? null }, request.id);
}

/** A senha atual, quando vem, é conferida com o mesmo limite de erros do login; errada, nenhum pedido nasce. */
async function secondFactorRequestProof(
  app: FastifyInstance,
  body: z.infer<typeof publicSecondFactorRequestSchema>,
): Promise<{ userId: string; origin: SecondFactorRequestOrigin; wait?: boolean } | undefined> {
  if ('challengeId' in body) {
    const challenge = await totpServiceFor(app).challengeOwner(body.challengeId);
    return challenge && { userId: challenge.userId, origin: challenge.method === 'google' ? 'google' : 'login' };
  }
  const userId = await app.accountFlows.passwordResetOwner(body.resetToken);
  if (!userId) return undefined;
  if (body.currentPassword === undefined) return { userId, origin: 'password_reset' };
  const user = await app.users.getUserById(userId);
  if (!user) return undefined;
  await assertPasswordWithinLimit(app, user, body.currentPassword);
  return { userId, origin: 'password_reset', wait: true };
}

/** A prova já valeu e a resposta segue. Se o cancelamento falhar agora, a hora do código já impede a liberação do pedido. */
async function cancelRequestAfterProof(request: FastifyRequest, app: FastifyInstance, userId: string): Promise<void> {
  await accountChangesFor(app).cancelSecondFactorRequest(userId).catch((error: unknown) => {
    request.log.error({ event: 'auth_second_factor_request_cancel_failed', userId, err: error }, 'pedido de segundo fator continuou aberto');
  });
}

/** "Não fui eu": com a prova do segundo fator, cancela a recuperação da própria conta; antes dela, só impede que conclua sozinha. */
export async function handleCancelOwnSecondFactorRequest(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<{ cancelled: boolean; awaitingDecision: boolean }>> {
  assertAllowedAuthOrigin(request, app.config);
  const proven = await app.secondFactorPolicy.sessionProven(request.authContext?.sessionId ?? '');
  const result = await accountChangesFor(app).stopOwnRecovery(requireAuthentication(request).id, proven);
  return successResponse({ cancelled: result === 'cancelled', awaitingDecision: result === 'awaiting_decision' }, request.id);
}

export async function handlePublicClaimPreview(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PublicAccountFlowOkResult>> {
  const params = publicClaimTokenParamsSchema.parse(request.params);
  const result = await app.accountFlows.previewClaim(params.token);

  if (!result.ok) {
    throwPublicAccountFlowError(result.code, result.message);
  }

  return successResponse(result, request.id);
}

export async function handlePublicClaimAccept(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PublicAccountFlowOkResult>> {
  const params = publicClaimTokenParamsSchema.parse(request.params);
  const body = publicClaimAcceptSchema.parse(request.body);
  const result = await app.accountFlows.acceptClaim(params.token, body);

  if (!result.ok) {
    throwPublicAccountFlowError(result.code, result.message);
  }

  return successResponse(result, request.id);
}

export async function handlePublicTeamInvitationPreview(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PublicAccountFlowOkResult>> {
  const params = publicTeamInvitationTokenParamsSchema.parse(request.params);
  const { invitation, user } = await openTeamInvitation(app, params.token);

  return successResponse({
    invitation: {
      tenantId: invitation.tenantId,
      companyId: invitation.companyId,
      role: invitation.role,
      status: invitation.status,
      expiresAt: invitation.expiresAt,
    },
    // Só o que quem convidou já sabia. Igual para conta nova e conta que já existe.
    user: {
      email: user.email,
      name: user.email.split('@')[0] ?? user.email,
      status: 'pending',
    },
  }, request.id);
}

/**
 * Aceite do convite. Conta nova (nunca teve senha nem vínculo) cria a senha aqui. Conta que já existe só
 * aceita com a própria sessão aberta, e a senha dela não é lida nem mudada. Tudo o que não serve recebe a
 * mesma resposta de convite inválido.
 */
export async function handlePublicTeamInvitationAccept(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PublicAccountFlowOkResult>> {
  const params = publicTeamInvitationTokenParamsSchema.parse(request.params);
  const body = publicTeamInvitationAcceptSchema.parse(request.body);
  const { invitation, user } = await openTeamInvitation(app, params.token);
  const accepted = request.actor
    ? await acceptTeamInvitationAsOwner(app, params.token, invitation, request.actor.id)
    : await acceptTeamInvitationWithPassword(app, params.token, invitation, user, body);

  return successResponse({
    accepted: true,
    user: {
      email: accepted.email,
      name: accepted.profile.displayName ?? accepted.email,
      status: accepted.status,
    },
    tenantId: invitation.tenantId,
    companyId: invitation.companyId,
    role: invitation.role,
  }, request.id);
}

type OpenTeamInvitation = Extract<Awaited<ReturnType<FastifyInstance['accountFlows']['previewTeamInvitation']>>, { ok: true }>['invitation'];

function invalidTeamInvitation(): never {
  throwPublicAccountFlowError('TEAM_INVITATION_INVALID', 'Convite invalido ou expirado.');
}

async function openTeamInvitation(app: FastifyInstance, token: string): Promise<{ invitation: OpenTeamInvitation; user: User }> {
  const preview = await app.accountFlows.previewTeamInvitation(token);
  const user = preview.ok ? await app.users.getUserById(preview.invitation.userId) : undefined;
  if (!preview.ok || !user) invalidTeamInvitation();
  return { invitation: preview.invitation, user };
}

async function acceptTeamInvitationAsOwner(
  app: FastifyInstance,
  token: string,
  invitation: OpenTeamInvitation,
  actorId: string,
): Promise<User> {
  if (actorId !== invitation.userId) invalidTeamInvitation();
  return withInvitationErrors(() => accountChangesFor(app).acceptInvitationAsOwner({ token, target: invitation }));
}

async function acceptTeamInvitationWithPassword(
  app: FastifyInstance,
  token: string,
  invitation: OpenTeamInvitation,
  user: User,
  body: PublicTeamInvitationAcceptBody,
): Promise<User> {
  if (!body.password) {
    throwPublicAccountFlowError('TEAM_INVITATION_PASSWORD_REQUIRED', 'Informe a senha ou entre na sua conta para aceitar o convite.');
  }
  const passwordDecision = await checkNewPassword(breachedPasswordCheckerFor(app), {
    password: body.password,
    email: user.email,
    ...(body.name ? { userName: body.name } : {}),
  });
  if (!passwordDecision.allowed) {
    throwPublicAccountFlowError(passwordDecision.code, passwordDecision.message);
  }
  // O hash vem antes da conferência: a resposta leva o mesmo tempo para conta nova e conta que já existe.
  const passwordHash = await new Argon2PasswordVerifier().hashPassword(body.password);
  if (user.status !== 'pending' || await hasActiveMembershipElsewhere(app, invitation)) invalidTeamInvitation();
  return withInvitationErrors(() => accountChangesFor(app).acceptInvitationWithPassword({ token, target: invitation, passwordHash }));
}

/** Conta pendente com vínculo ativo em outra empresa (contratação em andamento) só ativa pelo link do próprio e-mail. */
async function hasActiveMembershipElsewhere(app: FastifyInstance, invitation: OpenTeamInvitation): Promise<boolean> {
  try {
    const result = await app.database.getClient().execute(sql`
      SELECT 1 FROM list_user_tenant_memberships(${invitation.userId}) AS membership
       WHERE membership.status = 'active' AND membership.tenant_id <> ${invitation.tenantId}
      UNION ALL
      SELECT 1 FROM list_user_company_memberships(${invitation.userId}) AS membership
       WHERE membership.status = 'active'
         AND (membership.tenant_id <> ${invitation.tenantId} OR membership.company_id <> ${invitation.companyId})
       LIMIT 1
    `);
    return result.rows.length > 0;
  } catch (error) {
    // Sem banco só em testes e desenvolvimento; em produção a falha não libera a criação da senha.
    if (app.config.get('NODE_ENV') !== 'production') return false;
    app.log.error({ event: 'invitation_memberships_unavailable', err: error }, 'could not list the invited user memberships');
    throw authTemporarilyUnavailableError();
  }
}

async function withInvitationErrors(accept: () => Promise<User>): Promise<User> {
  try {
    return await accept();
  } catch (error) {
    if (!(error instanceof AccountChangeRejected)) throw error;
    // F0-D6f (BAIXO): acesso revogado depois do convite é 403 (não adianta repetir); falha momentânea é 503.
    if (error.reason === 'company_membership_inactive') {
      throwPublicAccountFlowError('TEAM_INVITATION_COMPANY_ACCESS_REVOKED', 'O acesso a esta empresa foi revogado.');
    }
    if (error.reason === 'membership_unavailable') {
      throwPublicAccountFlowError('TEAM_INVITATION_MEMBERSHIP_UNAVAILABLE', 'Nao foi possivel ativar a membership.');
    }
    if (error.reason === 'user_unavailable') {
      throwPublicAccountFlowError('TEAM_INVITATION_USER_UNAVAILABLE', 'Nao foi possivel ativar o usuario.');
    }
    return invalidTeamInvitation();
  }
}

export async function handlePublicAuthLogin(
  request: FastifyRequest,
  app: FastifyInstance,
  reply: FastifyReply,
): Promise<SuccessResponse<PublicAuthLoginResult | PublicAuthTotpRequiredResult>> {
  assertAllowedAuthOrigin(request, app.config);
  const body = publicAuthLoginSchema.parse(request.body);
  const useCase = new AuthenticateUserUseCase({
    analytics: app.analytics,
    users: app.users,
    credentials: app.credentials,
    passwordVerifier: new Argon2PasswordVerifier(),
    membership: app.membership,
    attempts: app.authAttempts,
    sessionRepository: app.sessions,
    tokenIssuer: new JwtTokenIssuer(createJwtAuthConfig(app.config)),
    authProvider: createPublicLoginAuthProvider(app, body.invitationToken),
    secondFactor: totpSecondFactorGate(app),
  });
  const result = await executeLogin(app, useCase,
    {
      email: body.email,
      password: body.password,
      ...(body.tenantSlug ? { tenantSlug: body.tenantSlug } : {}),
      ...(body.companySlug ? { companySlug: body.companySlug } : {}),
    },
    {
      sessionMetadata: sessionMetadataFromRequest({
        ip: request.ip,
        ...(typeof request.headers['user-agent'] === 'string'
          ? { userAgent: request.headers['user-agent'] }
          : {}),
      }),
    },
  );

  if (!result.success) {
    throw publicLoginError(result);
  }

  // F1-E3: quem tem TOTP recebe só o desafio; nenhum cookie, nenhum token.
  const totpRequired = await startTotpChallengeIfRequired(app, result, 'password');
  if (totpRequired) return successResponse(totpRequired, request.id);

  if (!result.session.issued) {
    throw new PublicAuthError('LOGIN_TOKEN_ISSUE_FAILED', 'Login token issue failed.');
  }
  const { sessionId } = result.session;
  const onboarding = await finishLoginOrRevoke(app, sessionId, async () => {
    // F1-D3: sem o auth.login na trilha, a sessão é revogada e o login falha (antes do cookie).
    await auditLoginOrRevoke(request, app, loginAuditInput(result, sessionId, 'password'));
    return resolveProfileOnboarding(app, {
      tenantId: result.membership.tenantId,
      companyIds: result.membership.companyIds,
      effectiveRole: result.membership.effectiveRole,
    });
  });
  setAuthRefreshCookie(reply, app.config, result.session.refreshToken);
  return successResponse(toPublicLoginResult(result, result.session, onboarding), request.id);
}

/**
 * Sessão de um login que já provou tudo: nasce, é conferida de novo contra a credencial e a chave de acesso usadas, vai
 * para a trilha e só então sai no cookie.
 */
export async function finishLogin(
  request: FastifyRequest,
  app: FastifyInstance,
  reply: FastifyReply,
  context: TotpLoginContext,
  proof: { authenticationMethods: string[]; secondFactor?: LoginAuditInput['secondFactor'] },
): Promise<SuccessResponse<PublicAuthLoginResult>> {
  // O usuário pode ter sido desativado nos minutos entre um passo e outro.
  const user = await app.users.getUserById(context.user.userId).catch((error: unknown) => loginUnavailable(app, error));
  if (!user || user.status !== 'active') {
    throw new PublicAuthError('LOGIN_USER_INACTIVE', 'A conta não está ativa.');
  }

  const session = await issueLoginSession({
    sessionRepository: app.sessions,
    tokenIssuer: new JwtTokenIssuer(createJwtAuthConfig(app.config)),
  }, {
    userId: context.user.userId,
    tenantId: context.tenantId,
    companyIds: context.companyIds,
    allowedBusinessUnitIds: context.allowedBusinessUnitIds,
    role: context.role,
    allowedRoles: context.allowedRoles,
    metadata: context.metadata,
    authenticationMethods: proof.authenticationMethods,
  }).catch((error: unknown) => loginUnavailable(app, error));
  if (!session.issued) {
    throw new PublicAuthError('LOGIN_TOKEN_ISSUE_FAILED', 'Login token issue failed.');
  }

  const result: Extract<LoginResult, { success: true }> = {
    success: true,
    user: context.user,
    membership: {
      tenantId: context.tenantId,
      companyIds: context.companyIds,
      allowedBusinessUnitIds: context.allowedBusinessUnitIds,
      effectiveRole: context.effectiveRole,
    },
    session,
  };
  const onboarding = await finishLoginOrRevoke(app, session.sessionId, async () => {
    await assertCredentialUnchanged(app, { userId: user.id, sessionId: session.sessionId, credential: context.credential });
    if (context.passkey) await assertPasskeyKept(request, app, context, session.sessionId);
    if (provesSecondFactor(proof.authenticationMethods)) await app.secondFactorPolicy.markSession(session.sessionId);
    await auditLoginOrRevoke(request, app, {
      ...loginAuditInput(result, session.sessionId, context.method),
      ...(proof.secondFactor ? { secondFactor: proof.secondFactor } : {}),
    });
    return resolveProfileOnboarding(app, {
      tenantId: context.tenantId,
      companyIds: context.companyIds,
      effectiveRole: context.effectiveRole,
    });
  });
  if (context.passkey) await cancelRequestAfterProof(request, app, context.user.userId);
  setAuthRefreshCookie(reply, app.config, session.refreshToken);
  return successResponse(toPublicLoginResult(result, session, onboarding), request.id);
}

/** Chave de acesso retirada ou suspensa enquanto o login terminava: a sessão que nasceu não vale. */
async function assertPasskeyKept(request: FastifyRequest, app: FastifyInstance, context: TotpLoginContext, sessionId: string): Promise<void> {
  const { userId } = context.user;
  if (!(await app.passkeys.listActive(userId)).some((passkey) => passkey.id === context.passkey?.id)) {
    await app.sessions.revokeSession({ sessionId }, { reasonCode: 'CREDENTIAL_CHANGED' });
    throw new PublicAuthError('TOTP_CHALLENGE_INVALID', 'Os dados de acesso desta conta mudaram agora. Entre de novo.');
  }
  await app.authSessionAudit.record({
    action: 'passkey_authenticated',
    status: 'success',
    userId,
    tenantId: context.tenantId,
    ...(context.companyIds[0] ? { companyId: context.companyIds[0] } : {}),
    sessionId,
    requestId: request.id,
    ...(context.metadata.ipHash ? { ipHash: context.metadata.ipHash } : {}),
    ...(context.metadata.userAgentHash ? { userAgentHash: context.metadata.userAgentHash } : {}),
  });
}

/**
 * F1-E3: `POST /api/auth/login/totp`. Confere o código (do aplicativo ou de recuperação) contra o
 * desafio criado no login e só então emite a sessão, com o mesmo cookie do login e `amr` com o
 * segundo fator. 5 erros matam o desafio; o código de recuperação usado sai da lista.
 */
export async function handlePublicAuthLoginTotp(
  request: FastifyRequest,
  app: FastifyInstance,
  reply: FastifyReply,
): Promise<SuccessResponse<PublicAuthLoginResult>> {
  assertAllowedAuthOrigin(request, app.config);
  const body = publicAuthLoginTotpSchema.parse(request.body);
  let completed;
  try {
    completed = await totpServiceFor(app).completeChallenge(body.challengeId, body.code, loginTotpAudit(request, app));
  } catch (error) {
    throw publicTotpError(error);
  }
  const context = completed.context;
  await cancelRequestAfterProof(request, app, context.user.userId);
  const response = await finishLogin(request, app, reply, context, {
    authenticationMethods: [FIRST_STEP_MARK[context.method], completed.method === 'totp' ? 'otp' : 'recovery'],
    secondFactor: completed.method,
  });
  request.log.info(
    { event: 'auth_totp_login_completed', userId: context.user.userId, method: completed.method },
    'login concluído com o segundo fator',
  );
  return response;
}

/** A chave de acesso só chega ao código quando não conferiu a pessoa: aí ela prova a posse (`hwk`), não `webauthn`. */
const FIRST_STEP_MARK: Readonly<Record<TotpLoginContext['method'], string>> = { password: 'pwd', google: 'fed', passkey: 'hwk' };

/** `GET /api/auth/step-up`: a confirmação desta sessão e os métodos que a pessoa tem. */
export async function handleStepUpStatus(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<IdentityOptions & { confirmed: boolean; confirmedUntil: string | null }>> {
  const actor = requireAuthentication(request);
  const until = identityConfirmedUntil(request);
  return successResponse({ confirmed: until !== undefined, confirmedUntil: until?.toISOString() ?? null, ...(await identityOptions(app, actor.id)) }, request.id);
}

/** `POST /api/auth/step-up/code`: código do aplicativo ou de recuperação, com a mesma trava e o mesmo gasto do login. */
export async function handleStepUpCode(request: FastifyRequest, app: FastifyInstance) {
  assertAllowedAuthOrigin(request, app.config);
  const actor = requireAuthentication(request);
  const body = publicAuthTotpCodeSchema.parse(request.body);
  let method;
  try {
    method = await totpServiceFor(app).verifyCode(actor.id, body.code, {
      accountCodesAlone: true,
      recoveryUsed: totpAuditWriter(request, app, 'auth.totp.recovery_used', 'Usou um código de recuperação para confirmar quem é'),
    });
  } catch (error) {
    if (error instanceof TotpError && error.code === 'TOTP_CODE_INVALID') {
      request.log.warn({ event: 'auth_step_up_rejected', userId: actor.id }, 'código da confirmação de identidade recusado');
    }
    throw publicTotpError(error);
  }
  return successResponse(await confirmIdentity(request, app, method === 'totp' ? 'otp' : 'recovery'), request.id);
}

/** `POST /api/auth/step-up/password`: serve só para cadastrar o primeiro método; não libera ação sensível. */
export async function handleStepUpPassword(request: FastifyRequest, app: FastifyInstance) {
  assertAllowedAuthOrigin(request, app.config);
  const actor = requireAuthentication(request);
  const body = stepUpPasswordSchema.parse(request.body);
  const user = await app.users.getUserById(actor.id);
  if (!user) throw new PublicAuthError('AUTH_SESSION_NOT_FOUND', 'Authenticated user was not found.');
  await assertPasswordWithinLimit(app, user, body.currentPassword);
  return successResponse(await confirmIdentity(request, app, 'pwd'), request.id);
}

const CONFIRMATION_LABELS = {
  webauthn: 'com chave de acesso', otp: 'com o código do aplicativo autenticador', recovery: 'com um código de recuperação', pwd: 'com a senha',
} as const;

/** Trilha primeiro: sem o registro, a confirmação não sai. Com chave ou código, a sessão fica provada até acabar. */
export async function confirmIdentity(request: FastifyRequest, app: FastifyInstance, mark: keyof typeof CONFIRMATION_LABELS) {
  await totpAuditWriter(request, app, 'auth.step_up', `Confirmou a identidade ${CONFIRMATION_LABELS[mark]}`)();
  const access = await issueStepUpAccess(app, request, [mark]);
  if (provesSecondFactor([mark])) {
    await app.secondFactorPolicy.markSession(access.sessionId);
    await cancelRequestAfterProof(request, app, requireAuthentication(request).id);
  }
  return access;
}

/** Ativar a chave ou o aplicativo nesta sessão já prova os dois. Se a marca falhar, a pessoa só confirma de novo. */
export async function markEnrolledSession(request: FastifyRequest, app: FastifyInstance): Promise<void> {
  const sessionId = request.authContext?.sessionId;
  if (!sessionId) return;
  await app.secondFactorPolicy.markSession(sessionId).catch((error: unknown) => {
    request.log.error({ event: 'second_factor_session_mark_failed', err: error }, 'sessão não ficou marcada com o segundo fator');
  });
}

/** `GET /api/auth/recovery-codes`: quantos valem; os códigos nunca voltam. */
export async function handleRecoveryCodesStatus(request: FastifyRequest, app: FastifyInstance): Promise<SuccessResponse<{ remaining: number; generatedAt: string | null }>> {
  const actor = requireAuthentication(request);
  try {
    const { remaining, generatedAt } = await totpServiceFor(app).recoveryCodes(actor.id);
    return successResponse({ remaining, generatedAt: generatedAt?.toISOString() ?? null }, request.id);
  } catch (error) {
    throw publicTotpError(error);
  }
}

/** `POST /api/auth/recovery-codes`: 10 códigos novos, mostrados só agora; os anteriores deixam de valer. */
export async function handleRecoveryCodesGenerate(request: FastifyRequest, app: FastifyInstance): Promise<SuccessResponse<{ recoveryCodes: string[] }>> {
  assertAllowedAuthOrigin(request, app.config);
  const actor = requireAuthentication(request);
  await assertEmailProven(app, actor.id);
  await requireMethodChangeConfirmation(app, request);
  try {
    const { recoveryCodes } = await accountChangesFor(app).replaceRecoveryCodes(
      { userId: actor.id, sessionId: request.authContext?.sessionId ?? '', ...requestDevice(request) },
      async (database) => {
        const generated = await totpServiceWithin(app, database).generateAccountCodes(actor.id);
        await totpAuditWriter(request, app, 'auth.recovery_codes.generate', 'Gerou códigos de recuperação da conta')(database?.getClient() as DatabaseTransaction | undefined);
        return generated;
      },
    );
    request.log.info({ event: 'auth_recovery_codes_generated', userId: actor.id }, 'códigos de recuperação gerados');
    return successResponse({ recoveryCodes }, request.id);
  } catch (error) {
    if (error instanceof AccountChangeRejected) throw enrollmentRejected(error);
    throw publicTotpError(error);
  }
}

/** F1-E3: `GET /api/auth/totp/status`. */
export async function handlePublicAuthTotpStatus(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<TotpStatus & { reauthentication: IdentityReauthentication }>> {
  const actor = requireAuthentication(request);
  const reauthentication = await reauthenticationFor(app, actor.id);
  try {
    return successResponse({ ...(await totpServiceFor(app).status(actor.id)), reauthentication }, request.id);
  } catch (error) {
    throw publicTotpError(error);
  }
}

/** F1-E3: `POST /api/auth/totp/setup` → `{ otpauthUrl }` (o segredo fica cifrado, pendente). */
export async function handlePublicAuthTotpSetup(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<{ otpauthUrl: string }>> {
  assertAllowedAuthOrigin(request, app.config);
  const actor = requireAuthentication(request);
  const body = publicAuthTotpSetupSchema.parse(request.body ?? {});
  await assertEmailProven(app, actor.id);
  await assertTotpSetupReauthentication(request, app, actor.id, body.currentPassword);
  await assertOtherMethodConfirmed(request, app, actor.id);
  const user = await app.users.getUserById(actor.id);
  try {
    const result = await totpServiceFor(app).beginSetup(actor.id, user?.email ?? actor.id);
    request.log.info({ event: 'auth_totp_setup_started', userId: actor.id }, 'configuração do 2FA iniciada');
    return successResponse(result, request.id);
  } catch (error) {
    throw publicTotpError(error);
  }
}

/** F1-E3: `POST /api/auth/totp/confirm { code }` → 10 códigos de recuperação, mostrados uma vez. */
export async function handlePublicAuthTotpConfirm(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<{ enabled: true; recoveryCodes: string[] }>> {
  assertAllowedAuthOrigin(request, app.config);
  const actor = requireAuthentication(request);
  const body = publicAuthTotpCodeSchema.parse(request.body);
  await assertEmailProven(app, actor.id);
  await assertOtherMethodConfirmed(request, app, actor.id);
  try {
    // F1-D3: auth.totp.enable na mesma transação que liga o 2FA; sem o evento, o 2FA não liga. O código errado volta
    // como valor: lançar aqui dentro desfaria também a contagem de erros.
    const confirmed = await enrollCredential(request, app, 'second_factor_enabled', async (database) => {
      try {
        return await totpServiceWithin(app, database).confirmSetup(actor.id, body.code, {
          enabled: totpAuditWriter(request, app, 'auth.totp.enable', 'Ligou a verificação em duas etapas'),
        });
      } catch (error) {
        if (error instanceof TotpError && error.code !== 'TOTP_UNAVAILABLE') return error;
        throw error;
      }
    });
    if (confirmed instanceof TotpError) throw confirmed;
    const { recoveryCodes } = confirmed;
    await markEnrolledSession(request, app);
    request.log.info({ event: 'auth_totp_enabled', userId: actor.id }, '2FA ligado');
    return successResponse({ enabled: true, recoveryCodes }, request.id);
  } catch (error) {
    if (error instanceof TotpError && error.code === 'TOTP_CODE_INVALID') {
      request.log.warn({ event: 'auth_totp_confirm_rejected', userId: actor.id }, 'código do 2FA recusado');
    }
    throw publicTotpError(error);
  }
}

/**
 * F1-E3: `POST /api/auth/totp/disable { code }` (código do aplicativo ou de recuperação).
 * F1-FIX3 item 3: só o código desliga; a senha sozinha não (corpo com `currentPassword` → 400).
 */
export async function handlePublicAuthTotpDisable(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<{ enabled: false }>> {
  assertAllowedAuthOrigin(request, app.config);
  const actor = requireAuthentication(request);
  const body = publicAuthTotpDisableSchema.parse(request.body ?? {});
  try {
    // F1-D3: auth.totp.disable na mesma transação que desliga (e recovery_used se o código for de recuperação). O código
    // errado volta como valor: lançar aqui dentro desfaria também a contagem de erros.
    const refused = await accountChangesFor(app).disableSecondFactor({ userId: actor.id, ...requestDevice(request) }, async (database) => {
      try {
        await totpServiceWithin(app, database).disable(actor.id, body.code, {
          disabled: totpAuditWriter(request, app, 'auth.totp.disable', 'Desligou a verificação em duas etapas'),
          recoveryUsed: async (transaction) => totpAuditWriter(request, app, 'auth.totp.recovery_used', 'Usou um código de recuperação da verificação em duas etapas')(transaction),
        });
        return undefined;
      } catch (error) {
        if (error instanceof TotpError && error.code !== 'TOTP_UNAVAILABLE') return error;
        throw error;
      }
    });
    if (refused) throw refused;
    request.log.info({ event: 'auth_totp_disabled', userId: actor.id }, '2FA desligado');
    return successResponse({ enabled: false }, request.id);
  } catch (error) {
    if (error instanceof AccountChangeRejected) {
      throw lastSignInMethod('Você só entra com chave de acesso. Crie uma senha antes de desligar a verificação em duas etapas.');
    }
    throw publicTotpError(error);
  }
}

export function lastSignInMethod(message: string): PublicAuthError {
  return new PublicAuthError('AUTH_LAST_SIGN_IN_METHOD', message);
}

/** Ligar segundo fator ou chave de acesso só depois de comprovar o e-mail da conta. */
export async function assertEmailProven(app: FastifyInstance, userId: string): Promise<void> {
  if (!(await isEmailProven(app, userId))) throw emailProofRequired();
}

/** O e-mail da conta já foi comprovado? Falha ao ler: 503, nunca um palpite. */
export async function isEmailProven(app: FastifyInstance, userId: string): Promise<boolean> {
  const credential = await app.credentials.getByUserId(userId).catch(() => {
    throw new PublicAuthError('CREDENTIALS_UNAVAILABLE', 'Credentials are unavailable.');
  });
  return credential?.emailVerified !== false;
}

function emailProofRequired(): PublicAuthError {
  return new PublicAuthError(
    'AUTH_EMAIL_PROOF_REQUIRED',
    'Antes, confirme que o e-mail da conta é seu: redefina a senha pelo link enviado ao e-mail ou entre com o Google.',
  );
}

/** Liga a credencial nova na fila da pessoa, conferindo de novo a sessão e o e-mail (os erros já saem públicos). */
export async function enrollCredential<T>(
  request: FastifyRequest,
  app: FastifyInstance,
  event: SecurityNoticeEvent,
  work: (database: DatabaseService | undefined) => Promise<T>,
): Promise<T> {
  const actor = requireAuthentication(request);
  try {
    return await accountChangesFor(app).enrollCredential({
      userId: actor.id, sessionId: request.authContext?.sessionId ?? '', notice: { event, ...requestDevice(request) },
    }, work);
  } catch (error) {
    if (!(error instanceof AccountChangeRejected)) throw error;
    throw enrollmentRejected(error);
  }
}

function enrollmentRejected(error: AccountChangeRejected): PublicAuthError {
  if (error.reason === 'email_unproven') return emailProofRequired();
  return new PublicAuthError('AUTH_SESSION_NOT_FOUND', 'Authenticated session was not found.');
}

/** A conta ou a senha mudou entre a conferência e a sessão nascer: a sessão é encerrada e a pessoa entra de novo. */
export async function assertCredentialUnchanged(
  app: FastifyInstance,
  input: { userId: string; sessionId: string; credential: string | undefined },
): Promise<void> {
  if (await accountChangesFor(app).keepSessionIfUnchanged(input)) return;
  throw new PublicAuthError('TOTP_CHALLENGE_INVALID', 'Os dados de acesso desta conta mudaram agora. Entre de novo.');
}


/**
 * F1-FIX1 + F1-FIX3 item 4: reautenticação para LIGAR o 2FA. Conta com senha: a senha atual (sem
 * ela ou errada, AUTH_PASSWORD_CURRENT_INVALID). Conta sem senha: a sessão desta requisição tem de
 * ser ativa, do próprio usuário e nascida de um login há menos de 5 minutos; senão
 * AUTH_REAUTH_REQUIRED (403), e a pessoa entra de novo com o Google.
 */
async function assertTotpSetupReauthentication(
  request: FastifyRequest,
  app: FastifyInstance,
  userId: string,
  currentPassword: string | undefined,
): Promise<void> {
  if (await reauthenticationFor(app, userId) === 'password') {
    await assertCurrentPassword(app, userId, currentPassword ?? '');
    return;
  }
  if (!await enteredRecently(app, request)) {
    throw new PublicAuthError(
      'AUTH_REAUTH_REQUIRED',
      'Para sua segurança, saia e entre de novo com o Google; depois ligue a verificação em até 5 minutos.',
      undefined,
      { reauthentication: 'recent_login' },
    );
  }
}

/** Quem já tem chave de acesso ou códigos confirma com eles antes de ligar o 2FA. Com o 2FA já ligado, o serviço recusa. */
async function assertOtherMethodConfirmed(request: FastifyRequest, app: FastifyInstance, userId: string): Promise<void> {
  const { methods } = await identityOptions(app, userId);
  if (methods.length > 0 && !methods.includes('totp')) await requireMethodChangeConfirmation(app, request);
}

function totpSecondFactorGate(app: FastifyInstance): SecondFactorGate {
  return {
    async isRequired(userId) {
      try {
        return await totpServiceFor(app).isEnabled(userId);
      } catch (error) {
        // Sem como saber se há 2FA: o login para (503), nunca segue sem o segundo fator.
        if (error instanceof TotpError) throw authTemporarilyUnavailableError();
        throw error;
      }
    },
  };
}

async function startTotpChallengeIfRequired(
  app: FastifyInstance,
  result: Extract<LoginResult, { success: true }>,
  method: TotpLoginContext['method'],
  credential?: string,
): Promise<PublicAuthTotpRequiredResult | null> {
  if (result.session.issued || result.session.reason !== 'SECOND_FACTOR_REQUIRED') return null;
  const context = loginChallengeContext(result, method, credential);
  try {
    return { status: 'totp_required', ...(await totpServiceFor(app).startChallenge(context.user.userId, context)) };
  } catch (error) {
    throw publicTotpError(error);
  }
}

/** O que o passo seguinte do login precisa para abrir a sessão. */
export function loginChallengeContext(
  result: Extract<LoginResult, { success: true }>,
  method: TotpLoginContext['method'],
  credential?: string,
): TotpLoginContext {
  const pending = result.pendingSession;
  if (!pending) throw new PublicAuthError('LOGIN_TOKEN_ISSUE_FAILED', 'Login token issue failed.');
  const mark = pending.credential ?? credential;
  return {
    method,
    user: result.user,
    tenantId: pending.tenantId,
    companyIds: pending.companyIds,
    allowedBusinessUnitIds: pending.allowedBusinessUnitIds,
    role: pending.role,
    allowedRoles: pending.allowedRoles,
    effectiveRole: result.membership.effectiveRole,
    ...(mark ? { credential: mark } : {}),
    metadata: pending.metadata,
  };
}

export async function handlePublicAuthRefresh(
  request: FastifyRequest,
  app: FastifyInstance,
  reply: FastifyReply,
): Promise<SuccessResponse<PublicAuthRefreshResult>> {
  assertAllowedAuthOrigin(request, app.config);
  const body = publicAuthRefreshSchema.parse(request.body);
  const refreshToken = readAuthRefreshCookie(request, app.config);
  if (!refreshToken) {
    clearAuthRefreshCookie(reply, app.config);
    throw new PublicAuthError('AUTH_REFRESH_INVALID', 'Refresh token is invalid.');
  }
  // Sem conseguir ler a sessão, nada é recusado nem renovado: o cookie fica e a pessoa tenta de novo.
  const unavailable = (error: unknown): never => {
    request.log.error({ event: 'auth_refresh_unavailable', err: error }, 'não foi possível conferir a sessão na renovação');
    throw authTemporarilyUnavailableError(ACCESS_CHECK_UNAVAILABLE_MESSAGE);
  };
  const validation = await app.sessions.validateSession(body.sessionId).catch(unavailable);

  if (!validation.valid) {
    clearAuthRefreshCookie(reply, app.config);
    throw publicRefreshErrorFromCode(validation.code);
  }

  const tokenIssuer = new JwtTokenIssuer(createJwtAuthConfig(app.config));
  const device = {
    ipHash: hashAuthAttemptValue(request.ip),
    ...(typeof request.headers['user-agent'] === 'string'
      ? { userAgentHash: hashAuthAttemptValue(request.headers['user-agent']) }
      : {}),
  };
  const tokenResult = await tokenIssuer.issueTokenPair({
    session: validation.session,
    allowedRoles: [validation.session.role],
    renewal: { presentedToken: refreshToken, ...(body.attemptId ? { attemptId: body.attemptId } : {}), ...device },
  });

  if (!tokenResult.success) {
    clearAuthRefreshCookie(reply, app.config);
    throw new PublicAuthError('AUTH_REFRESH_INVALID', 'Refresh token is invalid.');
  }

  const rotation = await app.sessions.rotateRefreshToken({
    sessionId: body.sessionId,
    refreshToken,
    newRefreshToken: tokenResult.tokens.refreshToken,
    issuedForSession: tokenIssuer.isRefreshTokenOf(body.sessionId, refreshToken),
    validatedSession: validation.session,
    audit: { requestId: request.id, ...device },
  }).catch(unavailable);

  if (!rotation.success) {
    clearAuthRefreshCookie(reply, app.config);
    throw publicRefreshErrorFromCode(rotation.code);
  }

  setAuthRefreshCookie(reply, app.config, rotation.refreshToken);

  return successResponse(
    {
      accessToken: tokenResult.tokens.accessToken,
      expiresAt: new Date(Date.now() + tokenResult.tokens.expiresIn * 1000).toISOString(),
      sessionId: rotation.session.id,
      ...(await resolveProfileOnboarding(app, {
        tenantId: rotation.session.tenantId,
        companyIds: rotation.session.companyIds,
        effectiveRole: rotation.session.role,
      })),
    },
    request.id,
  );
}

export async function handlePublicAuthLogout(
  request: FastifyRequest,
  app: FastifyInstance,
  reply: FastifyReply,
): Promise<SuccessResponse<PublicAuthLogoutResult>> {
  assertAllowedAuthOrigin(request, app.config);
  const body = publicAuthLogoutSchema.parse(request.body);
  const refreshToken = readAuthRefreshCookie(request, app.config);
  // Encerrar todas pode parar no pedido de confirmação: aí a sessão atual, e o cookie dela, continuam.
  if (!body.revokeAllDevices) clearAuthRefreshCookie(reply, app.config);

  const session = await app.sessions.getSessionById(body.sessionId);
  if (!session) {
    throw new PublicAuthError('AUTH_LOGOUT_SESSION_NOT_FOUND', 'Logout session was not found.');
  }

  // Também o cookie imediatamente anterior desta sessão: a renovação pode ter valido sem a resposta chegar ao navegador.
  const known = await Promise.all([app.sessions.getRefreshTokenHash(session.id), app.sessions.getPreviousRefreshTokenHash(session.id)]);
  if (!refreshToken || !known.includes(hashSessionToken(refreshToken))) {
    throw new PublicAuthError(
      'AUTH_LOGOUT_SESSION_MISMATCH',
      'Logout session does not match refresh credential.',
    );
  }
  if (body.revokeAllDevices) {
    if (requireAuthentication(request).id !== session.userId) throw new PublicAuthError('AUTH_LOGOUT_SESSION_MISMATCH', 'Logout session does not match the user.');
    await requireMethodChangeConfirmation(app, request);
    clearAuthRefreshCookie(reply, app.config);
  }

  const wasActive = session.status !== 'revoked';
  if (body.revokeAllDevices) {
    await app.sessions.revokeAllUserSessions({
      userId: session.userId,
      reasonCode: 'PUBLIC_LOGOUT_ALL_DEVICES',
    });
  } else if (wasActive) {
    await app.sessions.revokeSession({ sessionId: body.sessionId });
  }
  if (wasActive || body.revokeAllDevices) await auditLogout(request, app, session, body.revokeAllDevices);

  return successResponse(
    {
      loggedOut: true,
      revokedAllDevices: body.revokeAllDevices,
    },
    request.id,
  );
}

export async function handlePublicAuthMe(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PublicAuthMeResult & { secondFactor: SecondFactorState & { recovery: OwnSecondFactorRequest | null } }>> {
  requireAuthentication(request);
  const actor = request.actor;
  const authContext = request.authContext;
  const userContext = request.userContext;
  const membershipContext = request.membershipContext;

  if (!actor || !authContext?.sessionId || !userContext || !membershipContext) {
    throw new PublicAuthError('AUTH_LOGOUT_SESSION_MISMATCH', 'Authenticated context is invalid.');
  }

  const session = await app.sessions.getSessionById(authContext.sessionId);
  if (!session || session.userId !== actor.id) {
    throw new PublicAuthError(
      'AUTH_LOGOUT_SESSION_NOT_FOUND',
      'Authenticated session was not found.',
    );
  }

  const recovery = await accountChangesFor(app).openSecondFactorRequest(actor.id);
  return successResponse(
    {
      ...(await buildPublicAuthMeResult(app, { userContext, membershipContext, session, currentSessionId: authContext.sessionId })),
      secondFactor: {
        ...(await secondFactorStateOf(app, request)),
        recovery: recovery ? { ...recovery, canCancel: await app.secondFactorPolicy.sessionProven(authContext.sessionId) } : null,
      },
    },
    request.id,
  );
}

/**
 * F1-E1: `POST /api/auth/session/company`. Troca a empresa da sessão NO SERVIDOR: valida o vínculo
 * ativo do usuário com a empresa (empresa e inquilino, em qualquer inquilino dele), emite um par
 * novo no escopo dela (mesmo cookie de refresh do login), revoga a sessão atual (o token antigo
 * passa a receber 401) e devolve o corpo do `/api/auth/me` já no escopo novo.
 *
 * Exige o cookie de refresh da própria sessão, como o logout: só o token de acesso (curto) não
 * basta para ganhar uma sessão nova com refresh. A sessão nova herda o prazo absoluto da atual.
 */
export async function handlePublicAuthSessionCompany(
  request: FastifyRequest,
  app: FastifyInstance,
  reply: FastifyReply,
): Promise<SuccessResponse<PublicAuthSessionCompanyResult>> {
  assertAllowedAuthOrigin(request, app.config);
  requireAuthentication(request);
  const body = publicAuthSessionCompanySchema.parse(request.body);
  const actor = request.actor;
  const authContext = request.authContext;
  const userContext = request.userContext;
  if (!actor || !authContext?.sessionId || !userContext || !request.membershipContext) {
    throw new PublicAuthError('AUTH_SESSION_NOT_FOUND', 'Authenticated session was not found.');
  }

  const current = await app.sessions.getSessionById(authContext.sessionId);
  if (!current || current.userId !== actor.id || current.status !== 'active') {
    throw new PublicAuthError('AUTH_SESSION_NOT_FOUND', 'Authenticated session was not found.');
  }
  const refreshToken = readAuthRefreshCookie(request, app.config);
  const currentRefreshHash = await app.sessions.getRefreshTokenHash(current.id);
  if (!refreshToken || !currentRefreshHash || hashSessionToken(refreshToken) !== currentRefreshHash) {
    throw new PublicAuthError(
      'AUTH_SESSION_COOKIE_MISMATCH',
      'Sua sessão precisa ser renovada. Entre novamente para trocar de empresa.',
    );
  }

  const target = await resolveCompanySwitchTarget(companySwitchPorts(app, current.tenantId), {
    userId: actor.id,
    companyId: body.companyId,
  });
  if (!target.ok) {
    throw target.code === 'COMPANY_SUSPENDED'
      ? new PublicAuthError(
        'COMPANY_SUSPENDED',
        'Esta empresa está suspensa. Fale com o administrador dela ou escolha outra empresa.',
      )
      : new PublicAuthError(
        'COMPANY_NOT_ALLOWED',
        'Você não tem acesso ativo a esta empresa. Peça acesso ao administrador dela ou escolha outra empresa.',
      );
  }

  const switchAudit = companySwitchAudit(request, app, {
    actorId: actor.id,
    from: { tenantId: current.tenantId, companyId: request.membershipContext.companyId ?? null },
    target,
  });
  let reissued;
  try {
    reissued = await reissueSessionForCompany(
      {
        sessions: app.sessions,
        tokenIssuer: new JwtTokenIssuer(createJwtAuthConfig(app.config)),
        // F1-D3: session.company.switch na empresa de DESTINO, na mesma transação da troca.
        ...(switchAudit ? { onSwitched: switchAudit } : {}),
      },
      { current, currentRefreshTokenHash: currentRefreshHash, target },
    );
  } catch (error) {
    if (error instanceof AuditWriteError) {
      request.log.error({ event: 'audit_trail_write_failed', action: 'session.company.switch', userId: actor.id }, 'troca de empresa desfeita: a trilha de auditoria não gravou');
      throw authTemporarilyUnavailableError();
    }
    if (error instanceof CompanySwitchConflictError) {
      throw new PublicAuthError(
        'AUTH_SESSION_COOKIE_MISMATCH',
        'Sua sessão precisa ser renovada. Entre novamente para trocar de empresa.',
      );
    }
    if (error instanceof CompanySwitchIssueError) {
      throw new PublicAuthError('LOGIN_TOKEN_ISSUE_FAILED', 'Não foi possível trocar de empresa agora. Tente de novo.');
    }
    throw error;
  }

  setAuthRefreshCookie(reply, app.config, reissued.tokens.refreshToken);
  const me = await buildPublicAuthMeResult(app, {
    userContext,
    membershipContext: target.membership,
    session: reissued.session,
    currentSessionId: reissued.session.id,
  });

  return successResponse({
    ...me,
    accessToken: reissued.tokens.accessToken,
    expiresAt: new Date(Date.now() + reissued.tokens.expiresIn * 1000).toISOString(),
    sessionId: reissued.session.id,
  }, request.id);
}

/*
 * F1-D3: trilha de auditoria da sessão e do 2FA.
 *   - auth.login: falha fechada. A sessão já foi criada (o caso de uso do login cria e emite); se o
 *     evento não grava, a sessão é revogada e o login devolve 503, antes de qualquer cookie.
 *   - auth.logout: sair NUNCA é bloqueado (manter viva uma sessão que a pessoa pediu para encerrar
 *     é pior). Se o evento não grava, o motivo vai para o log (`audit_trail_write_failed`).
 *   - session.company.switch e auth.totp.*: na MESMA transação da mudança (troca de sessão;
 *     escrita do 2FA). Sem o evento, a mudança é desfeita.
 * Login de quem não tem empresa (nada a registrar na trilha de empresa) só vai para o log.
 */
type LoginAuditInput = {
  sessionId: string;
  userId: string;
  tenantId: string;
  companyIds: readonly string[];
  effectiveRole: string;
  method: 'password' | 'google' | 'passkey';
  secondFactor?: 'totp' | 'recovery_code' | 'password';
};

const LOGIN_METHOD_LABELS: Readonly<Record<LoginAuditInput['method'], string>> = {
  password: 'com senha',
  google: 'com o Google',
  passkey: 'com chave de acesso',
};

function actorKindForRoles(roles: readonly (string | undefined)[]): AuditActorKind {
  return roles.includes('accountant') ? 'contador' : 'user';
}

function loginAuditInput(
  result: Extract<LoginResult, { success: true }>,
  sessionId: string,
  method: LoginAuditInput['method'],
): LoginAuditInput {
  return {
    sessionId,
    userId: result.user.userId,
    tenantId: result.membership.tenantId,
    companyIds: result.membership.companyIds,
    effectiveRole: result.membership.effectiveRole,
    method,
  };
}

async function auditLoginOrRevoke(request: FastifyRequest, app: FastifyInstance, input: LoginAuditInput): Promise<void> {
  const sink = auditSinkOf(app);
  if (!sink) return;
  const companyId = input.companyIds[0];
  if (!companyId) {
    request.log.warn({ event: 'audit_trail_skipped', action: 'auth.login', reason: 'login_without_company', userId: input.userId }, 'login sem empresa: nada a registrar na trilha da empresa');
    return;
  }
  try {
    await sink.record(request, {
      action: 'auth.login',
      resource: 'session',
      recordId: input.sessionId,
      scope: { tenantId: input.tenantId, companyId },
      actorId: input.userId,
      actorKind: actorKindForRoles([input.effectiveRole]),
      summary: `Entrou no sistema ${LOGIN_METHOD_LABELS[input.method]}${input.secondFactor ? (input.secondFactor === 'password' ? ' e a senha' : ' e a verificação em duas etapas') : ''}`,
      after: { method: input.method, ...(input.secondFactor ? { secondFactor: input.secondFactor } : {}) },
    });
  } catch (error) {
    request.log.error({ event: 'audit_trail_write_failed', action: 'auth.login', userId: input.userId, error }, 'login recusado: a trilha de auditoria não gravou');
    await app.sessions.revokeSession({ sessionId: input.sessionId }, { reasonCode: 'AUDIT_TRAIL_UNAVAILABLE' }).catch(() => undefined);
    throw authTemporarilyUnavailableError();
  }
}

async function auditLogout(request: FastifyRequest, app: FastifyInstance, session: AuthSession, allDevices: boolean): Promise<void> {
  const sink = auditSinkOf(app);
  const companyId = session.companyIds[0];
  if (!sink || !companyId) return;
  try {
    await sink.record(request, {
      action: 'auth.logout',
      resource: 'session',
      recordId: session.id,
      scope: { tenantId: session.tenantId, companyId },
      actorId: session.userId,
      actorKind: actorKindForRoles([session.role]),
      summary: allDevices ? 'Saiu do sistema em todos os aparelhos' : 'Saiu do sistema',
    });
  } catch (error) {
    request.log.error({ event: 'audit_trail_write_failed', action: 'auth.logout', reason: 'logout_not_blocked', userId: session.userId, error }, 'logout concluído sem o registro na trilha de auditoria');
  }
}

function companySwitchAudit(
  request: FastifyRequest,
  app: FastifyInstance,
  input: {
    actorId: string;
    from: { tenantId: string; companyId: string | null };
    target: { tenantId: string; companyId: string; membership: MembershipContext };
  },
) {
  const sink = auditSinkOf(app);
  if (!sink) return undefined;
  return async (session: AuthSession, transaction?: DatabaseTransaction): Promise<void> => {
    await recordAuditMaybeInForeignTransaction(sink, request, {
      action: 'session.company.switch',
      resource: 'session',
      recordId: session.id,
      scope: { tenantId: input.target.tenantId, companyId: input.target.companyId },
      actorId: input.actorId,
      actorKind: actorKindForRoles([input.target.membership.companyRole, input.target.membership.tenantRole]),
      summary: 'Entrou nesta empresa pela troca de empresa',
      before: { tenantId: input.from.tenantId, companyId: input.from.companyId },
      after: { tenantId: input.target.tenantId, companyId: input.target.companyId },
    }, transaction);
  };
}

/** Evento do 2FA no escopo da sessão (a empresa em que a pessoa está). Sem empresa: só o log. */
function totpAuditWriter(request: FastifyRequest, app: FastifyInstance, action: string, summary: string) {
  return async (transaction?: DatabaseTransaction): Promise<void> => {
    const sink = auditSinkOf(app);
    const actorId = request.actor?.id;
    const tenantId = request.membershipContext?.tenantId;
    const companyId = request.membershipContext?.companyId;
    if (!sink || !actorId) return;
    if (!tenantId || !companyId) {
      request.log.warn({ event: 'audit_trail_skipped', action, reason: 'session_without_company', userId: actorId }, 'sessão sem empresa: nada a registrar na trilha da empresa');
      return;
    }
    await recordAuditMaybeInForeignTransaction(sink, request, {
      action,
      resource: 'user',
      recordId: actorId,
      scope: { tenantId, companyId },
      summary,
    }, transaction);
  };
}

/** Código de recuperação no login: na empresa do login (contexto do desafio), na transação que o consome. */
function loginTotpAudit(request: FastifyRequest, app: FastifyInstance): TotpAudit {
  return {
    recoveryUsed: async (transaction, context) => {
      const sink = auditSinkOf(app);
      const companyId = context?.companyIds[0];
      if (!sink || !context || !companyId) return;
      await recordAuditMaybeInForeignTransaction(sink, request, {
        action: 'auth.totp.recovery_used',
        resource: 'user',
        recordId: context.user.userId,
        scope: { tenantId: context.tenantId, companyId },
        actorId: context.user.userId,
        actorKind: actorKindForRoles([context.effectiveRole]),
        summary: 'Entrou com um código de recuperação da verificação em duas etapas',
      }, transaction);
    },
  };
}

function companySwitchPorts(app: FastifyInstance, currentTenantId: string): CompanySwitchPorts {
  return {
    async listUserTenantIds(userId) {
      return (await listUserTenants(app, userId, { tenantId: currentTenantId })).map((tenant) => tenant.tenantId);
    },
    async resolveMembership(input) {
      return app.membership.resolveMembership(createTenantContext({
        identity: { tenantId: input.tenantId, actorId: input.actorId, companyId: input.companyId },
        scope: 'company',
        source: 'system_operation',
        systemOperation: true,
        policy: { allowSystemOperation: true, allowedCompanyIds: [input.companyId] },
      }), input);
    },
    async getCompany(tenantId, companyId) {
      return app.companies.getCompanyById(tenantSystemContext(tenantId), companyId);
    },
  };
}

function tenantSystemContext(tenantId: string) {
  return createTenantContext({
    identity: { tenantId },
    scope: 'tenant',
    source: 'system_operation',
    systemOperation: true,
    policy: { allowSystemOperation: true },
  });
}

/**
 * Inquilinos com vínculo ativo do usuário (list_login_tenants). Sem o banco (testes e
 * desenvolvimento em memória) fica só o inquilino da sessão atual; em produção a falha sobe
 * (503), para a troca não responder "sem acesso" quando o problema é o banco.
 */
async function listUserTenants(
  app: FastifyInstance,
  userId: string,
  current: { tenantId: string; tenantRole?: string },
): Promise<Array<{ tenantId: string; tenantRole?: string }>> {
  try {
    return (await listLoginTenants(app, userId)).map((row) => ({ tenantId: row.tenantId, tenantRole: row.role }));
  } catch (error) {
    refuseUnreadTenants(app, error);
    return [{ tenantId: current.tenantId, ...(current.tenantRole ? { tenantRole: current.tenantRole } : {}) }];
  }
}

/** Nomes das empresas em que a pessoa tem vínculo ativo, em todos os inquilinos dela. */
export async function listUserCompanyNames(app: FastifyInstance, userId: string, currentTenantId: string): Promise<string[]> {
  const tenants = await listUserTenants(app, userId, { tenantId: currentTenantId });
  const names = await Promise.all(tenants.map(async ({ tenantId }) => {
    const context = tenantSystemContext(tenantId);
    const memberships = (await app.membership.listCompanies(context, { actorId: userId, tenantId })).filter((membership) => membership.status === 'active');
    const companies = await Promise.all(memberships.map((membership) => app.companies.getCompanyById(context, membership.companyId)));
    return companies.flatMap((company) => (company?.tenantId === tenantId ? [company.name] : []));
  }));
  return [...new Set(names.flat())].sort((left, right) => left.localeCompare(right, 'pt-BR'));
}

/** Empresas com vínculo ativo (inquilino e empresa) em todos os inquilinos do usuário. */
async function listUserCompanies(
  app: FastifyInstance,
  userId: string,
  membershipContext: MembershipContext,
): Promise<PublicAuthCompanySummary[]> {
  const tenants = await listUserTenants(app, userId, {
    tenantId: membershipContext.tenantId,
    tenantRole: membershipContext.tenantRole,
  });
  const perTenant = await Promise.all(tenants.map(async (tenant) => {
    const context = tenantSystemContext(tenant.tenantId);
    const tenantRole = tenant.tenantId === membershipContext.tenantId
      ? membershipContext.tenantRole
      : tenant.tenantRole ?? 'viewer';
    const memberships = (await app.membership.listCompanies(context, { actorId: userId, tenantId: tenant.tenantId }))
      .filter((membership) => membership.status === 'active' && membership.tenantId === tenant.tenantId);
    return Promise.all(memberships.map(async (membership): Promise<PublicAuthCompanySummary> => {
      const company = await app.companies.getCompanyById(context, membership.companyId);
      const known = company && company.tenantId === tenant.tenantId ? company : undefined;
      const scope = { tenantId: tenant.tenantId, companyId: membership.companyId };
      const isSessionCompany = tenant.tenantId === membershipContext.tenantId && membership.companyId === membershipContext.companyId;
      const [businessBranch, access] = await Promise.all([
        readCompanyMenu(app, scope).then((menu) => menu.businessBranch),
        readEffectiveAccess(app, scope, userId, isSessionCompany
          ? rolesFromMembership(membershipContext)
          : { activeTenantRole: tenantRole, companyRole: membership.role }),
      ]);
      return {
        id: membership.companyId,
        companyId: membership.companyId,
        tenantId: tenant.tenantId,
        ...(known ? { name: known.name, slug: known.slug, createdAt: known.createdAt, status: known.status } : {}),
        businessBranch,
        role: effectiveMembershipRole(tenantRole, membership.role),
        profileName: access?.profileName ?? null,
      };
    }));
  }));
  return perTenant.flat().sort((left, right) => (left.name ?? left.id).localeCompare(right.name ?? right.id, 'pt-BR'));
}

/** F1-C4: ramo da empresa em company_settings; sem configuração ou sem leitura, null. */
async function readCompanyMenu(app: FastifyInstance, scope: { tenantId: string; companyId: string }): Promise<{ businessBranch: string | null; menuPinned: string[] }> {
  try {
    const settings = await app.companySettings.get(tenantSystemContext(scope.tenantId), scope);
    return { businessBranch: settings.businessBranch ?? null, menuPinned: [...(settings.menuPinned ?? [])] };
  } catch (error) {
    app.log.warn({ event: 'auth_me_business_branch_unavailable', err: error, companyId: scope.companyId }, 'could not read the company branch');
    return { businessBranch: null, menuPinned: [] };
  }
}

/** F1-C4: acesso efetivo (AccessService). Falha de leitura vira null no seletor; o servidor continua negando. */
async function readEffectiveAccess(
  app: FastifyInstance,
  scope: { tenantId: string; companyId: string },
  userId: string,
  roles: { activeTenantRole: string | null; companyRole: string | null },
): Promise<EffectiveAccess | null> {
  if (!app.hasDecorator('access')) return null;
  try {
    return await app.access.effectiveFor(scope.tenantId, scope.companyId, userId, roles);
  } catch (error) {
    app.log.warn({ event: 'auth_me_access_unavailable', err: error, companyId: scope.companyId }, 'could not read the effective access');
    return null;
  }
}

async function buildPublicAuthMeResult(
  app: FastifyInstance,
  input: {
    userContext: NonNullable<FastifyRequest['userContext']>;
    membershipContext: MembershipContext;
    session: AuthSession;
    currentSessionId: string;
  },
): Promise<PublicAuthMeResult> {
  const { userContext, membershipContext, session } = input;
  const effectiveRole = effectiveMembershipRole(membershipContext.tenantRole, membershipContext.companyRole);
  const companies = await listUserCompanies(app, userContext.userId, membershipContext);
  const sessionCompanyId = membershipContext.companyId;
  const sessionScope = sessionCompanyId ? { tenantId: membershipContext.tenantId, companyId: sessionCompanyId } : undefined;
  const [access, companyMenu] = sessionScope
    ? await Promise.all([
      readEffectiveAccess(app, sessionScope, userContext.userId, rolesFromMembership(membershipContext)),
      readCompanyMenu(app, sessionScope),
    ])
    : [null, null];
  const onboarding = await resolveProfileOnboarding(app, {
    tenantId: membershipContext.tenantId,
    companyIds: membershipContext.companyId
      ? [membershipContext.companyId]
      : membershipContext.allowedCompanyIds,
    effectiveRole: profileOnboardingRole(
      membershipContext.tenantRole,
      membershipContext.companyRole,
    ),
  });

  return {
    user: {
      userId: userContext.userId,
      name: userContext.profile.displayName ?? userContext.userId,
      status: userContext.status,
    },
    tenant: {
      tenantId: membershipContext.tenantId,
    },
    companies,
    activeCompanyId: membershipContext.companyId ?? null,
    company: sessionCompanyId ? { companyId: sessionCompanyId, businessBranch: companyMenu?.businessBranch ?? null, menuPinned: companyMenu?.menuPinned ?? [] } : null,
    access,
    memberships: {
      tenantRole: membershipContext.tenantRole,
      ...(membershipContext.companyRole ? { companyRole: membershipContext.companyRole } : {}),
      status: membershipContext.status,
      roles: [...membershipContext.roles],
    },
    permissions: permissionsForRole(effectiveRole),
    effectiveRole,
    currentSession: toPublicSessionSummary(session, input.currentSessionId),
    ...onboarding,
  };
}

export async function handlePublicAuthSessions(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<{ sessions: PublicAuthSessionSummary[] }>> {
  requireAuthentication(request);
  const actor = request.actor;
  const authContext = request.authContext;

  if (!actor || !authContext?.sessionId) {
    throw new PublicAuthError('AUTH_LOGOUT_SESSION_MISMATCH', 'Authenticated context is invalid.');
  }

  const currentSessionId = authContext.sessionId;
  const tenantId = actor.tenantId ?? request.membershipContext?.tenantId;
  if (!tenantId) {
    throw new PublicAuthError('AUTH_SESSION_FORBIDDEN', 'Authenticated tenant context is invalid.');
  }
  const sessions = await app.sessions.listActiveSessionsByUser(actor.id, tenantId);

  return successResponse(
    {
      sessions: sessions.map((session) => toPublicSessionSummary(session, currentSessionId)),
    },
    request.id,
  );
}

/** SEG-13: só a sessão aberta da própria pessoa recebe a chave, da empresa em que ela está. Chave de API não tem sessão nem rascunho. */
export async function handlePublicAuthDraftKey(
  request: FastifyRequest,
  app: FastifyInstance,
  reply: FastifyReply,
): Promise<SuccessResponse<{ companyId: string; userId: string; key: string }>> {
  const actor = requireAuthentication(request);
  const tenantId = request.membershipContext?.tenantId;
  const companyId = request.membershipContext?.companyId;
  if (!request.authContext?.sessionId || !tenantId || !companyId) {
    throw new PublicAuthError('AUTH_SESSION_FORBIDDEN', 'Authenticated company context is invalid.');
  }
  reply.header('cache-control', 'no-store');
  return successResponse({
    companyId,
    userId: actor.id,
    key: draftKeyOf(app.config.get('JWT_SECRET'), { tenantId, companyId, userId: actor.id }),
  }, request.id);
}

export async function handlePublicAuthSecurityEvents(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<{ events: PublicAuthSecurityEventSummary[] }>> {
  const actor = requireAuthentication(request);
  const tenantId = actor.tenantId ?? request.membershipContext?.tenantId;
  if (!tenantId) {
    throw new PublicAuthError('AUTH_SESSION_FORBIDDEN', 'Authenticated tenant context is invalid.');
  }
  const events = (await app.authSessionAudit.listByUser(actor.id))
    .filter((event) => (!event.tenantId || event.tenantId === tenantId) && isUserVisibleSecurityAction(event.action))
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    .slice(0, 50)
    .map((event): PublicAuthSecurityEventSummary => ({
      id: event.id,
      action: event.action,
      status: event.status,
      createdAt: event.createdAt,
      ...(event.reasonCode ? { reasonCode: event.reasonCode } : {}),
      ...(event.userAgentHash ? { deviceHint: sanitizeHashHint(event.userAgentHash) } : {}),
    }));

  return successResponse({ events }, request.id);
}

function isUserVisibleSecurityAction(action: AuthSessionAuditAction): boolean {
  return action === 'session_created'
    || action === 'session_revoked'
    || action === 'session_device_renamed'
    || action === 'session_revoke_all_requested'
    || action === 'refresh_reused'
    || action === 'refresh_failed'
    || action === 'passkey_registered'
    || action === 'passkey_authenticated'
    || action === 'passkey_authentication_failed'
    || action === 'passkey_removed'
    || action === 'credential_removed'
    || action === 'second_factor_request';
}

export async function handlePublicAuthOtherSessionsRevoke(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PublicAuthOtherSessionsRevokeResult>> {
  requireAuthentication(request);
  const actor = request.actor;
  const currentSessionId = request.authContext?.sessionId;
  if (!actor || !currentSessionId) {
    throw new PublicAuthError('AUTH_LOGOUT_SESSION_MISMATCH', 'Authenticated context is invalid.');
  }
  const tenantId = actor.tenantId ?? request.membershipContext?.tenantId;
  if (!tenantId) {
    throw new PublicAuthError('AUTH_SESSION_FORBIDDEN', 'Authenticated tenant context is invalid.');
  }
  await requireMethodChangeConfirmation(app, request);
  const result = await app.sessions.revokeOtherUserSessions({
    userId: actor.id,
    currentSessionId,
    tenantId,
    reasonCode: 'USER_REVOKED_OTHER_SESSIONS',
  });
  return successResponse({
    revoked: true,
    revokedCount: result.revokedCount,
    preservedSessionId: currentSessionId,
  }, request.id);
}

export async function handlePublicAuthSessionRename(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PublicAuthSessionRenameResult>> {
  const params = publicAuthSessionParamsSchema.parse(request.params);
  const body = publicAuthSessionRenameSchema.parse(request.body);
  const { currentSessionId, session } = await resolveOwnedPublicSession(
    request,
    app,
    params.sessionId,
  );
  const updated = await app.sessions.updateSessionMetadata({
    sessionId: session.id,
    metadata: {
      ...session.metadata,
      deviceName: sanitizeDeviceLabel(body.deviceLabel),
    },
  });

  if (!updated) {
    throw new PublicAuthError('AUTH_SESSION_NOT_FOUND', 'Session was not found.');
  }

  return successResponse(
    {
      session: toPublicSessionSummary(updated, currentSessionId),
    },
    request.id,
  );
}

export async function handlePublicAuthSessionRevoke(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PublicAuthSessionRevokeResult>> {
  const params = publicAuthSessionParamsSchema.parse(request.params);
  const { currentSessionId, session } = await resolveOwnedPublicSession(
    request,
    app,
    params.sessionId,
  );

  if (session.status !== 'revoked') {
    await app.sessions.revokeSession({ sessionId: session.id });
  }

  return successResponse(
    {
      revoked: true,
      sessionId: session.id,
      current: session.id === currentSessionId,
    },
    request.id,
  );
}

/**
 * F0-B7 (Ruling da D7): os fluxos de conta que gravam no registro de tentativas do login seguem a
 * mesma regra dele — sem o registro, 503 com Retry-After em vez de 500. F0-B8: inclui o cadastro.
 */
async function withAttemptsAvailable<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof AuthAttemptsUnavailableError) throw authTemporarilyUnavailableError();
    throw error;
  }
}

/**
 * Sem o registro de tentativas não existe proteção contra força bruta, então
 * nenhum login segue: nem com credencial válida. A falha acontece antes da
 * emissão da sessão, e aqui ela vira 503 estável em vez de 500.
 */
export async function executeLogin(
  app: FastifyInstance,
  useCase: AuthenticateUserUseCase,
  ...args: Parameters<AuthenticateUserUseCase['execute']>
): Promise<LoginResult> {
  try {
    return await useCase.execute(...args);
  } catch (error) {
    if (error instanceof AuthAttemptsUnavailableError) throw authTemporarilyUnavailableError();
    return loginUnavailable(app, error);
  }
}

/** Leitura ou gravação que não terminou no meio da entrada: ninguém entra e nada diz que a senha está errada; o motivo fica no log. */
function loginUnavailable(app: FastifyInstance, error: unknown): never {
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  if (typeof status === 'number') throw error;
  app.log.error({ event: 'auth_login_unavailable', err: error }, 'a entrada parou no meio: leitura ou gravação indisponível');
  throw authTemporarilyUnavailableError();
}

/** O que falta depois que a sessão nasceu. Se não terminar, a pessoa não recebe o token: a sessão é encerrada. */
async function finishLoginOrRevoke<T>(app: FastifyInstance, sessionId: string, work: () => Promise<T>): Promise<T> {
  return withLoginAvailable(app, () => keepSessionIf(app.sessions, sessionId, work));
}

/** Passo da entrada: recusa com motivo segue como está; leitura ou gravação que não terminou vira 503. */
export async function withLoginAvailable<T>(app: FastifyInstance, step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    return loginUnavailable(app, error);
  }
}

export function publicLoginError(result: Extract<LoginResult, { success: false }>): PublicAuthError {
  if (result.code === 'LOGIN_BRUTE_FORCE_BLOCKED') {
    return new PublicAuthError('LOGIN_BRUTE_FORCE_BLOCKED', 'Too many login attempts.');
  }
  if (result.code === 'CREDENTIALS_UNAVAILABLE') {
    return new PublicAuthError('CREDENTIALS_UNAVAILABLE', 'Authentication is temporarily unavailable.');
  }
  if (result.code === 'LOGIN_TENANT_SELECTION_REQUIRED' && result.selectableTenants?.length) {
    // The password was already verified, so naming the actor's own companies
    // adds no disclosure. Masking this as "invalid credentials" locked these
    // accounts out of the product with a message that was simply untrue.
    return new PublicAuthError(
      'LOGIN_TENANT_SELECTION_REQUIRED',
      'Selecione a empresa para continuar.',
      409,
      { tenants: result.selectableTenants },
    );
  }

  return new PublicAuthError('LOGIN_PASSWORD_INVALID', 'Invalid login credentials.');
}

function publicRefreshErrorFromCode(code: string): PublicAuthError {
  if (code === 'SESSION_EXPIRED') {
    return new PublicAuthError('AUTH_REFRESH_SESSION_EXPIRED', 'Refresh session expired.');
  }

  if (code === 'SESSION_REVOKED') {
    return new PublicAuthError('AUTH_REFRESH_SESSION_REVOKED', 'Refresh session revoked.');
  }

  if (code === 'REFRESH_TOKEN_REUSED') {
    return new PublicAuthError('AUTH_REFRESH_REUSED', 'Refresh token was reused.');
  }

  return new PublicAuthError('AUTH_REFRESH_INVALID', 'Refresh token is invalid.');
}

async function resolveOwnedPublicSession(
  request: FastifyRequest,
  app: FastifyInstance,
  sessionId: string,
): Promise<{
  currentSessionId: string;
  session: AuthSession;
}> {
  requireAuthentication(request);
  const actor = request.actor;
  const authContext = request.authContext;

  if (!actor || !authContext?.sessionId) {
    throw new PublicAuthError('AUTH_SESSION_FORBIDDEN', 'Authenticated context is invalid.');
  }

  const session = await app.sessions.getSessionById(sessionId);
  if (!session) {
    throw new PublicAuthError('AUTH_SESSION_NOT_FOUND', 'Session was not found.');
  }

  const tenantId = actor.tenantId ?? request.membershipContext?.tenantId;
  if (!tenantId || session.userId !== actor.id || session.tenantId !== tenantId) {
    throw new PublicAuthError(
      'AUTH_SESSION_FORBIDDEN',
      'Session does not belong to authenticated user.',
    );
  }

  return { currentSessionId: authContext.sessionId, session };
}

export function createPublicLoginAuthProvider(app: FastifyInstance, invitationToken?: string): AuthProvider {
  return {
    // O login só chama aqui depois de conferir a senha ou a identidade do Google.
    async resolveTenantId(input) {
      if (invitationToken && input.userId) await acceptInvitationOnLogin(app, invitationToken, input.userId);
      return resolveTenantIdFromSlug(app, input.tenantSlug, input.userId);
    },
    async listSelectableTenants({ userId }) {
      try {
        const rows = await listLoginTenants(app, userId);
        if (rows.length < 2) {
          return [];
        }
        return rows
          .map((row) => ({ id: row.tenantId, slug: row.slug, name: row.name }))
          .sort((left, right) => left.name.localeCompare(right.name, 'pt-BR'));
      } catch {
        // A lookup failure must not turn into a different login outcome.
        return [];
      }
    },
    async resolveCompanyId(input) {
      if (!input.companySlug) {
        return undefined;
      }

      const tenantId = await resolveTenantIdFromSlug(app, input.tenantSlug, input.userId);
      if (!tenantId) {
        return undefined;
      }
      const tenantContext = createTenantContext({
        identity: { tenantId },
        scope: 'tenant',
        source: 'system_operation',
        systemOperation: true,
        policy: {
          allowSystemOperation: true,
        },
      });
      const company = await app.companies.getCompanyBySlug(tenantContext, input.companySlug);

      return company?.id;
    },
  };
}

/**
 * Quem já participa de alguma empresa aceita o convite depois, com a sessão aberta. Quem não participa de
 * nenhuma não consegue abrir sessão; por isso o convite dela é aceito no próprio login.
 */
async function acceptInvitationOnLogin(app: FastifyInstance, token: string, userId: string): Promise<void> {
  try {
    if ((await listLoginTenants(app, userId)).length > 0) return;
  } catch {
    // Sem banco (testes e desenvolvimento) o login não consulta os vínculos; em produção ele falha adiante.
    return;
  }
  const preview = await app.accountFlows.previewTeamInvitation(token);
  if (!preview.ok || preview.invitation.userId !== userId) return;
  try {
    await accountChangesFor(app).acceptInvitationAsOwner({ token, target: preview.invitation });
  } catch (error) {
    // Convite que deixou de valer: o login segue e responde que não há empresa.
    if (!(error instanceof AccountChangeRejected)) throw error;
  }
}

async function resolveTenantIdFromSlug(
  app: FastifyInstance,
  tenantSlug: string | undefined,
  userId?: string | undefined,
): Promise<string | undefined> {
  if (!tenantSlug) {
    return resolveSingleTenantIdForUser(app, userId);
  }

  const isProduction = app.config.get('NODE_ENV') === 'production';

  if (!isProduction && tenantSlug === 'tenant-one') {
    return 'tenant_1';
  }

  if (!userId) {
    return isProduction ? undefined : tenantSlug.replace(/-/gu, '_');
  }

  try {
    return (await listLoginTenants(app, userId)).find((tenant) => tenant.slug === tenantSlug)?.tenantId;
  } catch (error) {
    refuseUnreadTenants(app, error);
    // Test/dev fallbacks may not have a database-backed tenant lookup.
    return tenantSlug.replace(/-/gu, '_');
  }
}

/** Em produção, empresas que não puderam ser lidas não viram "sem vínculo": 503, e a tentativa não conta como recusa. */
function refuseUnreadTenants(app: FastifyInstance, error: unknown): void {
  if (app.config.get('NODE_ENV') !== 'production') return;
  app.log.error({ event: 'auth_user_tenants_unavailable', err: error }, 'could not list the user tenants');
  throw authTemporarilyUnavailableError();
}

async function resolveSingleTenantIdForUser(
  app: FastifyInstance,
  userId: string | undefined,
): Promise<string | undefined> {
  if (!userId) {
    return undefined;
  }

  try {
    const tenantIds = [...new Set((await listLoginTenants(app, userId)).map((row) => row.tenantId))].sort();

    return tenantIds.length === 1 ? tenantIds[0] : undefined;
  } catch (error) {
    refuseUnreadTenants(app, error);
    // Test/dev fallbacks may not have a database-backed tenant lookup.
    return 'tenant_1';
  }
}

type LoginTenantRow = {
  tenantId: string;
  slug: string;
  name: string;
  role: string;
};

async function listLoginTenants(app: FastifyInstance, userId: string): Promise<LoginTenantRow[]> {
  const result = await app.database.getClient().execute(sql`
    SELECT tenant_id, slug, name, role
    FROM list_login_tenants(${userId})
  `);

  return result.rows.flatMap((raw) => {
    const row = raw as Record<string, unknown>;
    const tenantId = typeof row.tenant_id === 'string' ? row.tenant_id : '';
    const slug = typeof row.slug === 'string' ? row.slug : '';
    const name = typeof row.name === 'string' ? row.name : '';
    const role = typeof row.role === 'string' ? row.role : '';
    return tenantId && slug && name && role ? [{ tenantId, slug, name, role }] : [];
  });
}

function toPublicLoginResult(
  result: Extract<LoginResult, { success: true }>,
  session: TokenPair,
  onboarding: { onboardingRequired: boolean; nextRoute: '/onboarding' | null },
): PublicAuthLoginResult {
  return {
    accessToken: session.accessToken,
    expiresAt: new Date(Date.now() + session.expiresIn * 1000).toISOString(),
    sessionId: session.sessionId,
    user: {
      userId: result.user.userId,
      name: result.user.name,
      status: result.user.status,
    },
    tenant: {
      tenantId: result.membership.tenantId,
    },
    companies: result.membership.companyIds.map((companyId) => ({ companyId })),
    permissions: permissionsForRole(result.membership.effectiveRole),
    effectiveRole: result.membership.effectiveRole,
    ...onboarding,
  };
}

async function resolveProfileOnboarding(
  app: FastifyInstance,
  input: { tenantId: string; companyIds: string[]; effectiveRole: string },
): Promise<{ onboardingRequired: boolean; nextRoute: '/onboarding' | null }> {
  if (!isProfileOnboardingResponsibleRole(input.effectiveRole)) {
    return { onboardingRequired: false, nextRoute: null };
  }
  const uniqueCompanyIds = [...new Set(input.companyIds)];
  if (uniqueCompanyIds.length !== 1) {
    return { onboardingRequired: false, nextRoute: null };
  }
  let status;
  try {
    status = await app.billingProvisioning.getProfileOnboardingStatus({
      tenantId: input.tenantId,
      companyId: uniqueCompanyIds[0]!,
    });
  } catch (error) {
    if (app.config.get('NODE_ENV') === 'production') throw error;
    return { onboardingRequired: false, nextRoute: null };
  }
  return {
    onboardingRequired: status.onboardingRequired,
    nextRoute: status.nextRoute,
  };
}

export function isProfileOnboardingResponsibleRole(role: string): boolean {
  return role === 'tenant_owner'
    || role === 'tenant_admin'
    || role === 'company_owner'
    || role === 'company_admin';
}

export function profileOnboardingRole(
  tenantRole: string,
  companyRole?: string,
): string {
  return effectiveMembershipRole(tenantRole, companyRole);
}

function toPublicSessionSummary(
  session: AuthSession,
  currentSessionId: string,
): PublicAuthSessionSummary {
  return {
    sessionId: session.id,
    current: session.id === currentSessionId,
    status: session.status,
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
    ...(session.lastUsedAt ? { lastUsedAt: session.lastUsedAt } : {}),
    ...(session.metadata.deviceName
      ? { deviceLabel: sanitizeDeviceLabel(session.metadata.deviceName) }
      : {}),
    ...(session.metadata.ipHash ? { ipHint: sanitizeHashHint(session.metadata.ipHash) } : {}),
    ...(session.metadata.userAgentHash
      ? { userAgentHint: sanitizeHashHint(session.metadata.userAgentHash) }
      : {}),
  };
}

function sanitizeDeviceLabel(value: string): string {
  return (
    value
      .replace(/[^\p{L}\p{N}\s._-]/gu, '')
      .trim()
      .slice(0, 80) || 'Unknown device'
  );
}

function sanitizeHashHint(value: string): string {
  return `${value.replace(/[^a-f0-9]/giu, '').slice(0, 8)}...`;
}

export function permissionsForRole(role: string): Permission[] {
  // super_admin e o papel do DONO no Supabase (adm.dz23.com.br). Ele nao
  // existia aqui: caia no default [] e qualquer endpoint gateado por
  // platform:read devolvia 401 para o proprio dono. Agora e alias de
  // platform_owner -- mesmo conjunto, porque a mesma pessoa opera os dois.
  if (role === 'platform_owner' || role === 'super_admin') {
    return [
      'platform:admin',
      'platform:read',
      'user:read:self',
      'company:read',
      'billing:read',
      'billing:manage',
      'workspace:data:read',
      'workspace:data:write',
      'storage:upload',
      'storage:read',
      'storage:delete',
      'ai:memory:index',
      'ai:memory:read',
      'sofia:memory:index',
      'sofia:memory:read',
      'sofia:forget:memory_document',
      'sofia:forget:customer',
      'sofia:forget:conversation',
      'sofia:forget:company',
      'sofia:forget:tenant',
      'sofia:forget:module',
    ];
  }

  if (role === 'tenant_owner' || role === 'tenant_admin') {
    return [
      'user:read:self',
      'company:read',
      'billing:read',
      'billing:manage',
      'workspace:data:read',
      'workspace:data:write',
      'storage:upload',
      'storage:read',
      'storage:delete',
      'ai:memory:index',
      'ai:memory:read',
      'sofia:memory:index',
      'sofia:memory:read',
    ];
  }

  // Read from the evaluator's own table, not restated here. The two lists had
  // drifted: an operator was told it held five read-only permissions while the
  // evaluator accepted eight, write and upload among them.
  // F1-FIX3: papéis de empresa pelo mapa único (vendedor e financeiro valem como operador).
  const actorRole = membershipRoleToActorRole(role);
  if (actorRole === 'manager' || actorRole === 'operator' || actorRole === 'viewer') {
    return [...COMPANY_ROLE_PERMISSIONS[actorRole]];
  }

  return [];
}

function accountFlowServices(app: FastifyInstance) {
  return {
    users: app.users,
    credentials: app.credentials,
    attempts: app.authAttempts,
    passwordVerifier: new Argon2PasswordVerifier(),
    database: app.database,
    accounts: accountChangesFor(app),
    secondFactor: totpServiceFor(app),
    breachedPasswords: breachedPasswordCheckerFor(app),
  };
}

function throwPublicAccountFlowError(code: string, message: string): never {
  throw new PublicAuthError(code as PublicAuthErrorCode, message);
}
