import { createTenantContext } from '../../tenant/index.js';
import { normalizeUserEmail } from '../../users/index.js';
import { passwordMark } from '../credentials/credential-mark.js';
import { loginInputSchema } from '../login/index.js';
import { DefaultLoginPolicy } from '../policies/index.js';

import { effectiveMembershipRole } from '../../membership/context/effective-role.js';
import type { MembershipService } from '../../membership/index.js';
import { membershipRoleToActorRole } from '../../security/rbac/membership-actor-role.js';
import type { ActorRole } from '../../security/rbac/index.js';
import type { UsersService } from '../../users/index.js';
import type { CredentialsService } from '../credentials/index.js';
import type { PasswordHash, PasswordVerifier } from '../password/index.js';
import { SessionPolicy, hashSessionToken, keepSessionIf } from '../sessions/index.js';
import type { SessionRepository } from '../sessions/index.js';
import type { AuthSessionMetadata } from '../sessions/index.js';
import type { TokenIssuer } from '../tokens/index.js';
import type {
  AuthAttemptRepository,
} from '../login/auth-attempt.repository.js';
import type {
  AuthProvider,
  LoginInput,
  LoginResult,
  LoginScopeInput,
  PendingLoginSession,
  SecondFactorGate,
} from '../login/index.js';
import type { AnalyticsService } from '../../analytics/index.js';

export type AuthenticateUserUseCaseDependencies = {
  users: UsersService;
  membership: MembershipService;
  attempts: AuthAttemptRepository;
  authProvider: AuthProvider;
  credentials?: CredentialsService;
  passwordVerifier?: PasswordVerifier;
  sessionRepository?: SessionRepository;
  tokenIssuer?: TokenIssuer;
  sessionPolicy?: SessionPolicy;
  policy?: DefaultLoginPolicy;
  recentFailureWindowMs?: number;
  analytics?: AnalyticsService;
  /**
   * F1-E3: com 2FA ligado, o login para aqui sem sessão e pede o código. F1-FIX1: obrigatória —
   * um novo ponto de login não pode esquecê-la (sem 2FA no ambiente, passe uma porta que responde
   * `false` de propósito).
   */
  secondFactor: SecondFactorGate;
};

export type AuthenticateUserExecutionContext = {
  sessionMetadata?: AuthSessionMetadata;
};

export class AuthenticateUserUseCase {
  private readonly policy: DefaultLoginPolicy;
  private readonly recentFailureWindowMs: number;

  constructor(private readonly dependencies: AuthenticateUserUseCaseDependencies) {
    // F1-FIX1: também em tempo de execução (chamada vinda de JS ou com cast), falha fechada.
    if (!dependencies.secondFactor || typeof dependencies.secondFactor.isRequired !== 'function') {
      throw new Error('AUTH_SECOND_FACTOR_GATE_REQUIRED');
    }
    this.policy = dependencies.policy ?? new DefaultLoginPolicy();
    this.recentFailureWindowMs = dependencies.recentFailureWindowMs ?? 15 * 60 * 1000;
  }

  async execute(rawInput: LoginInput, executionContext: AuthenticateUserExecutionContext = {}): Promise<LoginResult> {
    const parsed = loginInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        success: false,
        code: 'LOGIN_INVALID_INPUT',
        message: 'Login input is invalid.',
      };
    }

    const input = parsed.data;
    const email = normalizeUserEmail(input.email);
    const scope = loginScope(input);
    await this.record(email, scope, 'requested', 'LOGIN_REQUESTED', Boolean(input.password));

    const recentFailures = await this.dependencies.attempts.countRecentFailures({
      email,
      since: new Date(Date.now() - this.recentFailureWindowMs),
    });
    const initialDecision = this.policy.evaluate({
      email,
      password: input.password,
      recentFailures,
    });
    if (!initialDecision.allowed) {
      await this.record(email, scope, 'denied', initialDecision.code, Boolean(input.password));
      return failure(initialDecision.code, initialDecision.message);
    }

    const userValidation = await this.dependencies.users.validateUserActive({ email });
    if (!userValidation.valid) {
      const code = userValidation.code === 'USER_NOT_FOUND' ? 'LOGIN_USER_NOT_FOUND' : 'LOGIN_USER_INACTIVE';
      await this.spendPasswordCheck(input.password);
      await this.record(email, scope, 'failed', code, true);
      return failure(code, code === 'LOGIN_USER_NOT_FOUND' ? 'User was not found.' : 'User is not active.');
    }

    const userDecision = this.policy.evaluate({
      email,
      password: input.password,
      recentFailures,
      user: userValidation.context,
    });
    if (!userDecision.allowed) {
      await this.record(email, scope, 'denied', userDecision.code, true);
      return failure(userDecision.code, userDecision.message);
    }

    let verifiedPasswordVersion: number | undefined;
    if (this.dependencies.credentials && this.dependencies.passwordVerifier) {
      const credentialResult = await this.dependencies.credentials.verifyPassword({
        userId: userValidation.context.userId,
        password: input.password,
        passwordVerifier: this.dependencies.passwordVerifier,
      });

      if (!credentialResult.valid) {
        const code = loginCredentialFailureCode(credentialResult.code);
        if (code === 'LOGIN_CREDENTIAL_NOT_FOUND' || code === 'LOGIN_CREDENTIAL_INACTIVE') await this.spendPasswordCheck(input.password);
        // Sem as senhas à mão, nada foi recusado: não conta como erro da pessoa. Senha conferida e errada tem código próprio e sempre conta.
        if (code !== 'CREDENTIALS_UNAVAILABLE') await this.record(email, scope, 'failed', code, true);

        return failure(code, credentialFailureMessage(code));
      }
      verifiedPasswordVersion = credentialResult.credential.passwordVersion;
    } else if (this.dependencies.passwordVerifier && input.passwordHash) {
      const passwordResult = await this.dependencies.passwordVerifier.verifyPassword({
        password: input.password,
        passwordHash: input.passwordHash as PasswordHash,
      });

      if (!passwordResult.valid) {
        await this.record(email, scope, 'failed', 'LOGIN_PASSWORD_INVALID', true);
        return failure('LOGIN_PASSWORD_INVALID', 'Password is invalid.');
      }
    }

    const resolvedScope = {
      ...scope,
      userId: userValidation.context.userId,
      email,
    };
    const tenantId = await this.dependencies.authProvider.resolveTenantId(resolvedScope);
    if (!tenantId) {
      // Without an explicit tenant the provider can only answer when the actor
      // belongs to exactly one company. Belonging to several is not a failed
      // login, it is a question the caller has to answer.
      const selectableTenants = this.dependencies.authProvider.listSelectableTenants
        ? await this.dependencies.authProvider.listSelectableTenants({ userId: userValidation.context.userId })
        : [];
      if (selectableTenants.length > 1) {
        await this.record(email, scope, 'denied', 'LOGIN_TENANT_SELECTION_REQUIRED', true);
        return {
          success: false,
          code: 'LOGIN_TENANT_SELECTION_REQUIRED',
          message: 'Select which company to sign in to.',
          selectableTenants,
        };
      }
      await this.record(email, scope, 'failed', 'LOGIN_MEMBERSHIP_NOT_FOUND', true);
      return failure('LOGIN_MEMBERSHIP_NOT_FOUND', 'Tenant membership was not found.');
    }

    const companyId = scope.companySlug && this.dependencies.authProvider.resolveCompanyId
      ? await this.dependencies.authProvider.resolveCompanyId(resolvedScope)
      : undefined;
    const tenantContext = createTenantContext({
      identity: {
        tenantId,
        actorId: userValidation.context.userId,
        ...(companyId ? { companyId } : {}),
      },
      scope: companyId ? 'company' : 'actor',
      source: 'authenticated_actor',
      policy: {
        ...(companyId ? { allowedCompanyIds: [companyId] } : {}),
      },
    });
    const membership = await this.dependencies.membership.resolveMembership(tenantContext, {
      actorId: userValidation.context.userId,
      tenantId,
      ...(companyId ? { companyId } : {}),
    });

    if (!membership.success) {
      await this.record(email, scope, 'failed', 'LOGIN_MEMBERSHIP_NOT_FOUND', true);
      return failure('LOGIN_MEMBERSHIP_NOT_FOUND', 'Membership was not found.');
    }

    // F1-FIX3: mapa único de papel; papel de vínculo desconhecido não entra (falha fechada).
    const tokenRole = membershipRoleToActorRole(effectiveMembershipRole(membership.context.tenantRole, membership.context.companyRole));
    if (!tokenRole) {
      await this.record(email, scope, 'failed', 'LOGIN_MEMBERSHIP_NOT_FOUND', true);
      return failure('LOGIN_MEMBERSHIP_NOT_FOUND', 'Membership was not found.');
    }
    await this.dependencies.attempts.markSuccess({ email });
    const tokenAllowedRoles = uniqueActorRoles([
      tokenRole,
      ...membership.context.roles.map(membershipRoleToActorRole).filter((role): role is ActorRole => role !== undefined),
    ]);
    const pendingSession: PendingLoginSession = {
      userId: userValidation.context.userId,
      tenantId: membership.context.tenantId,
      companyIds: [...membership.context.allowedCompanyIds],
      allowedBusinessUnitIds: [...(membership.context.allowedBusinessUnitIds ?? [])],
      role: tokenRole,
      allowedRoles: tokenAllowedRoles,
      ...(verifiedPasswordVersion === undefined ? {} : { credential: passwordMark(verifiedPasswordVersion, 'active') }),
      metadata: executionContext.sessionMetadata ?? {},
    };
    const loginUser = {
      userId: userValidation.context.userId,
      name: userValidation.context.profile.displayName ?? userValidation.context.userId,
      status: userValidation.context.status,
    };
    const loginMembership = {
      tenantId: membership.context.tenantId,
      companyIds: [...membership.context.allowedCompanyIds],
      allowedBusinessUnitIds: [...(membership.context.allowedBusinessUnitIds ?? [])],
      effectiveRole: effectiveMembershipRole(membership.context.tenantRole, membership.context.companyRole),
    };

    // F1-E3: com 2FA ligado, nenhuma sessão nasce aqui. Falha ao consultar derruba o login
    // (lança); nunca vira login sem o segundo fator.
    if (await this.dependencies.secondFactor.isRequired(userValidation.context.userId)) {
      return {
        success: true,
        user: loginUser,
        membership: loginMembership,
        session: { issued: false, reason: 'SECOND_FACTOR_REQUIRED' },
        pendingSession,
      };
    }

    const session = this.dependencies.sessionRepository && this.dependencies.tokenIssuer
      ? await this.issueSession(pendingSession)
      : {
          issued: false as const,
          reason: 'TOKENS_NOT_IMPLEMENTED' as const,
        };

    // A senha conferida pode ter sido trocada enquanto a sessão nascia: nesse caso a sessão não vale.
    if (session.issued && this.dependencies.credentials && verifiedPasswordVersion !== undefined) {
      const credentials = this.dependencies.credentials;
      const readAgain = () => credentials.getByUserId(userValidation.context.userId);
      const current = await (this.dependencies.sessionRepository ? keepSessionIf(this.dependencies.sessionRepository, session.sessionId, readAgain) : readAgain());
      if (current?.status !== 'active' || current.passwordVersion !== verifiedPasswordVersion) {
        await this.dependencies.sessionRepository?.revokeSession({ sessionId: session.sessionId });
        await this.record(email, scope, 'failed', 'LOGIN_PASSWORD_INVALID', true);
        return failure('LOGIN_PASSWORD_INVALID', 'Password is invalid.');
      }
    }

    // Só aqui o login está provado: credencial válida, usuário ativo e
    // membership resolvido. Falha de analytics não pode impedir o retorno.
    this.dependencies.analytics?.capture({
      name: 'login_succeeded',
      identity: {
        userId: userValidation.context.userId,
        tenantId: membership.context.tenantId,
        ...(membership.context.companyId ? { companyId: membership.context.companyId } : {}),
      },
      properties: {
        effective_role: effectiveMembershipRole(membership.context.tenantRole, membership.context.companyRole),
        session_issued: session.issued === true,
      },
    });

    return {
      success: true,
      user: loginUser,
      membership: loginMembership,
      session,
    };
  }

  /** Sem senha para conferir, gasta o mesmo cálculo: a demora da resposta não distingue os casos. */
  private async spendPasswordCheck(password: string): Promise<void> {
    await this.dependencies.passwordVerifier?.hashPassword(password);
  }

  private async record(
    email: string,
    input: LoginScopeInput,
    status: Parameters<AuthAttemptRepository['recordAttempt']>[0]['status'],
    reason: Parameters<AuthAttemptRepository['recordAttempt']>[0]['reason'],
    passwordProvided: boolean,
  ): Promise<void> {
    await this.dependencies.attempts.recordAttempt({
      email,
      status,
      reason,
      passwordProvided,
      ...(input.tenantSlug ? { tenantSlug: input.tenantSlug } : {}),
      ...(input.companySlug ? { companySlug: input.companySlug } : {}),
    });
  }

  private async issueSession(input: PendingLoginSession): Promise<Exclude<LoginResult, { success: false }>['session']> {
    if (!this.dependencies.sessionRepository || !this.dependencies.tokenIssuer) {
      return {
        issued: false,
        reason: 'TOKENS_NOT_IMPLEMENTED',
      };
    }

    return issueLoginSession({
      sessionRepository: this.dependencies.sessionRepository,
      tokenIssuer: this.dependencies.tokenIssuer,
      ...(this.dependencies.sessionPolicy ? { sessionPolicy: this.dependencies.sessionPolicy } : {}),
    }, input);
  }
}

/**
 * Cria a sessão do login e o par de tokens (o hash do refresh fica gravado na sessão).
 * F1-E3: também usado depois do segundo fator, com `authenticationMethods` (ex.: pwd + otp).
 */
export async function issueLoginSession(
  dependencies: { sessionRepository: SessionRepository; tokenIssuer: TokenIssuer; sessionPolicy?: SessionPolicy },
  input: PendingLoginSession & { authenticationMethods?: string[] },
): Promise<Exclude<LoginResult, { success: false }>['session']> {
  const policy = dependencies.sessionPolicy ?? new SessionPolicy();
  const now = new Date();
  const session = await dependencies.sessionRepository.createSession({
    userId: input.userId,
    tenantId: input.tenantId,
    companyIds: input.companyIds,
    allowedBusinessUnitIds: input.allowedBusinessUnitIds,
    role: input.role,
    metadata: input.metadata ?? {},
    expiresAt: policy.refreshTokenExpiresAt(now).toISOString(),
  });
  return keepSessionIf(dependencies.sessionRepository, session.id, async () => {
    const tokenResult = await dependencies.tokenIssuer.issueTokenPair({
      session,
      allowedRoles: input.allowedRoles,
      issuedAt: now,
      ...(input.authenticationMethods?.length
        ? { authenticationMethods: input.authenticationMethods, authenticatedAt: now }
        : {}),
    });

    if (!tokenResult.success) {
      await dependencies.sessionRepository.revokeSession({ sessionId: session.id });
      return {
        issued: false,
        reason: 'TOKENS_NOT_IMPLEMENTED',
      };
    }

    await dependencies.sessionRepository.markRefreshRotated({
      sessionId: session.id,
      refreshTokenHash: hashSessionToken(tokenResult.tokens.refreshToken),
      refreshTokenVersion: session.refreshTokenVersion + 1,
      rotatedAt: now.toISOString(),
    });

    return tokenResult.tokens;
  });
}

function loginScope(input: LoginScopeInput): LoginScopeInput {
  return {
    ...(input.tenantSlug ? { tenantSlug: input.tenantSlug } : {}),
    ...(input.companySlug ? { companySlug: input.companySlug } : {}),
  };
}

function uniqueActorRoles(roles: ActorRole[]): ActorRole[] {
  return [...new Set(roles)];
}

function failure(code: Exclude<LoginResult, { success: true }>['code'], message: string): LoginResult {
  return {
    success: false,
    code,
    message,
  };
}

function loginCredentialFailureCode(
  code:
    | 'CREDENTIAL_NOT_FOUND'
    | 'CREDENTIAL_INACTIVE'
    | 'CREDENTIAL_REVOKED'
    | 'CREDENTIAL_ROTATING'
    | 'PASSWORD_INVALID'
    | 'PASSWORD_HASH_INVALID'
    | 'CREDENTIALS_UNAVAILABLE',
): Exclude<LoginResult, { success: true }>['code'] {
  if (code === 'CREDENTIAL_NOT_FOUND') {
    return 'LOGIN_CREDENTIAL_NOT_FOUND';
  }

  if (code === 'PASSWORD_INVALID' || code === 'PASSWORD_HASH_INVALID') {
    return 'LOGIN_PASSWORD_INVALID';
  }

  if (code === 'CREDENTIALS_UNAVAILABLE') {
    return 'CREDENTIALS_UNAVAILABLE';
  }

  return 'LOGIN_CREDENTIAL_INACTIVE';
}

function credentialFailureMessage(code: Exclude<LoginResult, { success: true }>['code']): string {
  if (code === 'LOGIN_CREDENTIAL_NOT_FOUND') {
    return 'Credential was not found.';
  }

  if (code === 'LOGIN_PASSWORD_INVALID') {
    return 'Password is invalid.';
  }

  if (code === 'CREDENTIALS_UNAVAILABLE') {
    return 'Credentials are unavailable.';
  }

  return 'Credential is not active.';
}
