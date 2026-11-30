import {
  AuthenticateUserUseCase,
  Argon2PasswordVerifier,
  DefaultPasswordHashPolicy,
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
} from '../../auth/index.js';
import { randomUUID } from 'node:crypto';
import {
  eq,
  sql,
} from 'drizzle-orm';
import { successResponse } from '../../core/responses.js';
import { assertAllowedAuthOrigin, requireAuthentication } from '../../security/index.js';
import { createTenantContext } from '../../tenant/index.js';
import { createJwtAuthConfig } from '../../security/index.js';
import { COMPANY_ROLE_PERMISSIONS } from '../../security/rbac/index.js';
import { PublicAuthError, authTemporarilyUnavailableError } from './public-auth.errors.js';
import {
  publicAuthLoginSchema,
  publicGoogleAuthSchema,
  publicAuthLogoutSchema,
  publicAuthOtpRequestSchema,
  publicAuthOtpVerifySchema,
  publicAuthPasswordResetConfirmSchema,
  publicAuthPasswordChangeSchema,
  publicAuthPasswordResetRequestSchema,
  publicAuthRegisterSchema,
  publicAuthRefreshSchema,
  publicAuthSessionParamsSchema,
  publicAuthSessionRenameSchema,
  publicClaimAcceptSchema,
  publicClaimTokenParamsSchema,
  publicTeamInvitationAcceptSchema,
  publicTeamInvitationTokenParamsSchema,
} from './public-auth.schemas.js';

import { effectiveMembershipRole } from '../../membership/context/effective-role.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { SuccessResponse } from '../../core/responses.js';
import type { AuthProvider, AuthSession, AuthSessionAuditAction, LoginResult, TokenPair } from '../../auth/index.js';
import type { PublicAuthErrorCode } from './public-auth.errors.js';
import type { Permission } from '../../security/index.js';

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
): Promise<SuccessResponse<PublicAuthLoginResult>> {
  assertAllowedAuthOrigin(request, app.config);
  const authenticated = await authenticateGoogleCredential(request, app);
  setAuthRefreshCookie(reply, app.config, authenticated.session.refreshToken);
  return successResponse(
    toPublicLoginResult(authenticated.result, authenticated.session, authenticated.onboarding),
    request.id,
  );
}

async function authenticateGoogleCredential(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<{
  result: Extract<LoginResult, { success: true }>;
  session: TokenPair;
  onboarding: { onboardingRequired: boolean; nextRoute: '/onboarding' | null };
}> {
  const { credential } = publicGoogleAuthSchema.parse(request.body);
  const clientId = googleAuthClientId(app);
  if (!clientId) throw new PublicAuthError('GOOGLE_AUTH_NOT_CONFIGURED', 'Entrar com Google não está configurado.');

  let identity;
  try {
    identity = await verifyGoogleIdToken(credential, clientId);
  } catch (error) {
    if (error instanceof GoogleIdentityError) {
      throw new PublicAuthError(error.code as PublicAuthErrorCode, error.message);
    }
    throw error;
  }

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

  if (user?.status === 'pending') {
    user = await app.users.activatePendingUser(user.id);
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

  const result = await executeLogin(new AuthenticateUserUseCase({
    analytics: app.analytics,
    users: app.users,
    membership: app.membership,
    attempts: app.authAttempts,
    sessionRepository: app.sessions,
    tokenIssuer: new JwtTokenIssuer(createJwtAuthConfig(app.config)),
    authProvider: createPublicLoginAuthProvider(app),
  }), { email: identity.email, password: 'google-federated-login-validation' }, {
    sessionMetadata: sessionMetadataFromRequest({
      ip: request.ip,
      ...(typeof request.headers['user-agent'] === 'string' ? { userAgent: request.headers['user-agent'] } : {}),
    }),
  });
  if (!result.success) throw publicLoginError(result);
  if (!result.session.issued) throw new PublicAuthError('LOGIN_TOKEN_ISSUE_FAILED', 'Login token issue failed.');
  const onboarding = await resolveProfileOnboarding(app, {
    tenantId: result.membership.tenantId,
    companyIds: result.membership.companyIds,
    effectiveRole: result.membership.effectiveRole,
  });
  return { result, session: result.session, onboarding };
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
  companies: Array<{
    companyId: string;
    name?: string;
    slug?: string;
    createdAt?: string;
  }>;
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
};

export async function handlePublicPasswordChange(
  request: FastifyRequest,
  app: FastifyInstance,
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
  const policy = new DefaultPasswordHashPolicy().validate({
    password: body.newPassword,
    email: user.email,
    userName: user.profile.displayName ?? user.email,
  });
  if (!policy.allowed) {
    throw new PublicAuthError(policy.code, policy.message);
  }

  const passwordHash = await passwordVerifier.hashPassword(body.newPassword);
  await app.credentials.rotatePasswordHash({
    userId: actor.id,
    passwordHash,
    passwordAlgorithm: 'argon2id',
    passwordVersion: verification.credential.passwordVersion + 1,
  });
  const revoked = await app.sessions.revokeOtherUserSessions({
    userId: actor.id,
    currentSessionId: authContext.sessionId,
    reasonCode: 'PASSWORD_CHANGED',
  });

  return successResponse({
    passwordChanged: true,
    revokedOtherSessions: revoked.revokedCount,
    preservedSessionId: authContext.sessionId,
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

  // A conta existe: credencial gravada e e-mail reservado. Ainda não há tenant
  // nesta etapa, então o evento entra só com o usuário.
  app.analytics.capture({
    name: 'signup_completed',
    identity: { userId: result.user.userId },
    properties: { signup_method: 'password' },
    dedupeKey: `signup:${result.user.userId}`,
  });

  return successResponse(result, request.id);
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
  const result = await app.accountFlows.confirmPasswordReset(body, accountFlowServices(app));

  if (!result.ok) {
    throwPublicAccountFlowError(result.code, result.message);
  }

  return successResponse(result, request.id);
}

export async function handlePublicOtpRequest(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PublicAccountFlowAcceptedResult>> {
  const body = publicAuthOtpRequestSchema.parse(request.body);
  const result = await withAttemptsAvailable(() => app.accountFlows.requestOtp(body, accountFlowServices(app)));

  return successResponse(result, request.id);
}

export async function handlePublicOtpVerify(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PublicAccountFlowOkResult>> {
  const body = publicAuthOtpVerifySchema.parse(request.body);
  const result = await app.accountFlows.verifyOtp(body);

  if (!result.ok) {
    throwPublicAccountFlowError(result.code, result.message);
  }

  return successResponse(result, request.id);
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
  const result = await app.accountFlows.previewTeamInvitation(params.token);

  if (!result.ok) {
    throwPublicAccountFlowError(result.code, result.message);
  }

  const user = await app.users.getUserById(result.invitation.userId);
  if (!user) {
    throwPublicAccountFlowError('TEAM_INVITATION_INVALID', 'Convite invalido ou expirado.');
  }

  return successResponse({
    invitation: {
      tenantId: result.invitation.tenantId,
      companyId: result.invitation.companyId,
      role: result.invitation.role,
      status: result.invitation.status,
      expiresAt: result.invitation.expiresAt,
    },
    user: {
      email: user.email,
      name: user.profile.displayName ?? user.email,
      status: user.status,
    },
  }, request.id);
}

export async function handlePublicTeamInvitationAccept(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PublicAccountFlowOkResult>> {
  const params = publicTeamInvitationTokenParamsSchema.parse(request.params);
  const body = publicTeamInvitationAcceptSchema.parse(request.body);
  const preview = await app.accountFlows.previewTeamInvitation(params.token);

  if (!preview.ok) {
    throwPublicAccountFlowError(preview.code, preview.message);
  }

  const user = await app.users.getUserById(preview.invitation.userId);
  if (!user) {
    throwPublicAccountFlowError('TEAM_INVITATION_INVALID', 'Convite invalido ou expirado.');
  }

  const passwordDecision = new DefaultPasswordHashPolicy().validate({
    password: body.password,
    email: user.email,
    userName: body.name ?? user.profile.displayName ?? user.email,
  });
  if (!passwordDecision.allowed) {
    throwPublicAccountFlowError(passwordDecision.code, passwordDecision.message);
  }

  const passwordVerifier = new Argon2PasswordVerifier();
  const credential = await app.credentials.getByUserId(user.id);
  const passwordHash = await passwordVerifier.hashPassword(body.password);
  if (credential) {
    await app.credentials.rotatePasswordHash({
      userId: user.id,
      passwordHash,
      passwordAlgorithm: 'argon2id',
      passwordVersion: credential.passwordVersion + 1,
    });
  } else {
    await app.credentials.savePasswordHash({
      userId: user.id,
      passwordHash,
      passwordAlgorithm: 'argon2id',
      passwordVersion: 1,
      status: 'active',
    });
  }

  const activeUser = await app.users.activatePendingUser(user.id);
  if (!activeUser) {
    throwPublicAccountFlowError('TEAM_INVITATION_USER_UNAVAILABLE', 'Nao foi possivel ativar o usuario.');
  }

  const tenantContext = createTenantContext({
    identity: {
      tenantId: preview.invitation.tenantId,
      companyId: preview.invitation.companyId,
    },
    scope: 'company',
    source: 'system_operation',
    policy: {
      requireTenant: true,
      requireCompany: true,
      allowSystemOperation: true,
      allowedCompanyIds: [preview.invitation.companyId],
    },
    systemOperation: true,
  });
  const memberships = await app.membership.activateInvitedMemberships(tenantContext, {
    tenantId: preview.invitation.tenantId,
    companyId: preview.invitation.companyId,
    actorId: user.id,
  });
  if (!memberships.tenantMembership || !memberships.companyMembership) {
    // F0-D6f (BAIXO): convite sem associação na empresa é convite inválido (404); acesso
    // revogado depois do convite é 403 (não adianta repetir); o resto segue 503.
    if (memberships.reason === 'company_membership_not_found') {
      throwPublicAccountFlowError('TEAM_INVITATION_INVALID', 'Convite invalido.');
    }
    if (memberships.reason === 'company_membership_inactive') {
      throwPublicAccountFlowError('TEAM_INVITATION_COMPANY_ACCESS_REVOKED', 'O acesso a esta empresa foi revogado.');
    }
    throwPublicAccountFlowError('TEAM_INVITATION_MEMBERSHIP_UNAVAILABLE', 'Nao foi possivel ativar a membership.');
  }

  const consumed = await app.accountFlows.consumeTeamInvitation(params.token);
  if (!consumed.ok) {
    throwPublicAccountFlowError(consumed.code, consumed.message);
  }

  return successResponse({
    accepted: true,
    user: {
      email: activeUser.email,
      name: activeUser.profile.displayName ?? activeUser.email,
      status: activeUser.status,
    },
    tenantId: preview.invitation.tenantId,
    companyId: preview.invitation.companyId,
    role: preview.invitation.role,
  }, request.id);
}

export async function handlePublicAuthLogin(
  request: FastifyRequest,
  app: FastifyInstance,
  reply: FastifyReply,
): Promise<SuccessResponse<PublicAuthLoginResult>> {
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
    authProvider: createPublicLoginAuthProvider(app),
  });
  const result = await executeLogin(useCase,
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

  if (!result.session.issued) {
    throw new PublicAuthError('LOGIN_TOKEN_ISSUE_FAILED', 'Login token issue failed.');
  }

  const onboarding = await resolveProfileOnboarding(app, {
    tenantId: result.membership.tenantId,
    companyIds: result.membership.companyIds,
    effectiveRole: result.membership.effectiveRole,
  });
  setAuthRefreshCookie(reply, app.config, result.session.refreshToken);
  return successResponse(toPublicLoginResult(result, result.session, onboarding), request.id);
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
  const validation = await app.sessions.validateSession(body.sessionId);

  if (!validation.valid) {
    clearAuthRefreshCookie(reply, app.config);
    throw publicRefreshErrorFromCode(validation.code);
  }

  const tokenIssuer = new JwtTokenIssuer(createJwtAuthConfig(app.config));
  const tokenResult = await tokenIssuer.issueTokenPair({
    session: validation.session,
    allowedRoles: [validation.session.role],
  });

  if (!tokenResult.success) {
    clearAuthRefreshCookie(reply, app.config);
    throw new PublicAuthError('AUTH_REFRESH_INVALID', 'Refresh token is invalid.');
  }

  const rotation = await app.sessions.rotateRefreshToken({
    sessionId: body.sessionId,
    refreshToken,
    newRefreshToken: tokenResult.tokens.refreshToken,
    validatedSession: validation.session,
    audit: {
      requestId: request.id,
      ipHash: hashAuthAttemptValue(request.ip),
      ...(typeof request.headers['user-agent'] === 'string'
        ? { userAgentHash: hashAuthAttemptValue(request.headers['user-agent']) }
        : {}),
    },
  });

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
  clearAuthRefreshCookie(reply, app.config);

  const session = await app.sessions.getSessionById(body.sessionId);
  if (!session) {
    throw new PublicAuthError('AUTH_LOGOUT_SESSION_NOT_FOUND', 'Logout session was not found.');
  }

  const currentRefreshHash = await app.sessions.getRefreshTokenHash(session.id);
  if (!refreshToken || !currentRefreshHash || hashSessionToken(refreshToken) !== currentRefreshHash) {
    throw new PublicAuthError(
      'AUTH_LOGOUT_SESSION_MISMATCH',
      'Logout session does not match refresh credential.',
    );
  }

  if (body.revokeAllDevices) {
    await app.sessions.revokeAllUserSessions({
      userId: session.userId,
      reasonCode: 'PUBLIC_LOGOUT_ALL_DEVICES',
    });
  } else if (session.status !== 'revoked') {
    await app.sessions.revokeSession({ sessionId: body.sessionId });
  }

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
): Promise<SuccessResponse<PublicAuthMeResult>> {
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

  const effectiveRole = effectiveMembershipRole(membershipContext.tenantRole, membershipContext.companyRole);
  const companyContext = createTenantContext({
    identity: { tenantId: membershipContext.tenantId },
    scope: 'tenant',
    source: 'system_operation',
    systemOperation: true,
    policy: { allowSystemOperation: true },
  });
  const companies = await Promise.all(membershipContext.allowedCompanyIds.map(async (companyId) => {
    const company = await app.companies.getCompanyById(companyContext, companyId);
    return company
      ? { companyId: company.id, name: company.name, slug: company.slug, createdAt: company.createdAt }
      : { companyId };
  }));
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

  return successResponse(
    {
      user: {
        userId: userContext.userId,
        name: userContext.profile.displayName ?? userContext.userId,
        status: userContext.status,
      },
      tenant: {
        tenantId: membershipContext.tenantId,
      },
      companies,
      memberships: {
        tenantRole: membershipContext.tenantRole,
        ...(membershipContext.companyRole ? { companyRole: membershipContext.companyRole } : {}),
        status: membershipContext.status,
        roles: [...membershipContext.roles],
      },
      permissions: permissionsForRole(effectiveRole),
      effectiveRole,
      currentSession: toPublicSessionSummary(session, authContext.sessionId),
      ...onboarding,
    },
    request.id,
  );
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
    .filter((event) => event.tenantId === tenantId && isUserVisibleSecurityAction(event.action))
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
    || action === 'passkey_removed';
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
async function executeLogin(
  useCase: AuthenticateUserUseCase,
  ...args: Parameters<AuthenticateUserUseCase['execute']>
): Promise<LoginResult> {
  try {
    return await useCase.execute(...args);
  } catch (error) {
    if (error instanceof AuthAttemptsUnavailableError) throw authTemporarilyUnavailableError();
    throw error;
  }
}

function publicLoginError(result: Extract<LoginResult, { success: false }>): PublicAuthError {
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

function createPublicLoginAuthProvider(app: FastifyInstance): AuthProvider {
  return {
    async resolveTenantId(input) {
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
  } catch {
    // Test/dev fallbacks may not have a database-backed tenant lookup.
  }

  return isProduction ? undefined : tenantSlug.replace(/-/gu, '_');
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
  } catch {
    // Test/dev fallbacks may not have a database-backed tenant lookup.
    return app.config.get('NODE_ENV') === 'production' ? undefined : 'tenant_1';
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
  if (role === 'manager' || role === 'company_owner' || role === 'company_admin') {
    return [...COMPANY_ROLE_PERMISSIONS.manager];
  }

  if (role === 'operator' || role === 'accountant' || role === 'lawyer') {
    return [...COMPANY_ROLE_PERMISSIONS.operator];
  }

  if (role === 'viewer') {
    return [...COMPANY_ROLE_PERMISSIONS.viewer];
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
  };
}

function throwPublicAccountFlowError(code: string, message: string): never {
  throw new PublicAuthError(code as PublicAuthErrorCode, message);
}
