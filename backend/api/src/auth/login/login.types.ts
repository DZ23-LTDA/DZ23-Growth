import type { MembershipContext } from '../../membership/index.js';
import type { UserContext } from '../../users/index.js';
import type { AuthSessionMetadata } from '../sessions/session.types.js';
import type { StructuralTokenPair, TokenPair } from '../tokens/index.js';

export type LoginInput = {
  email: string;
  password: string;
  passwordHash?: string;
  tenantSlug?: string;
  companySlug?: string;
};

export type LoginScopeInput = {
  tenantSlug?: string | undefined;
  companySlug?: string | undefined;
};

export type LoginAttemptStatus =
  | 'requested'
  | 'denied'
  | 'failed'
  | 'success';

export type LoginAttemptReason =
  | 'LOGIN_REQUESTED'
  | 'LOGIN_INVALID_INPUT'
  | 'LOGIN_USER_NOT_FOUND'
  | 'LOGIN_USER_INACTIVE'
  | 'LOGIN_BRUTE_FORCE_BLOCKED'
  | 'LOGIN_CREDENTIAL_NOT_FOUND'
  | 'LOGIN_CREDENTIAL_INACTIVE'
  | 'LOGIN_PASSWORD_INVALID'
  | 'CREDENTIALS_UNAVAILABLE'
  | 'AUTH_ATTEMPTS_UNAVAILABLE'
  | 'LOGIN_MEMBERSHIP_NOT_FOUND'
  | 'LOGIN_TENANT_SELECTION_REQUIRED'
  | 'LOGIN_SUCCESS';

export type LoginAttempt = {
  id: string;
  email: string;
  tenantSlug?: string;
  companySlug?: string;
  status: LoginAttemptStatus;
  reason: LoginAttemptReason;
  attemptedAt: string;
  passwordProvided: boolean;
};

export type LoginResult =
  | {
      success: true;
      user: {
        userId: string;
        name: string;
        status: string;
      };
      membership: {
        tenantId: string;
        companyIds: string[];
        allowedBusinessUnitIds?: string[];
        effectiveRole: string;
      };
      session: StructuralTokenPair | TokenPair;
      /**
       * F1-E3: presente quando `session.reason === 'SECOND_FACTOR_REQUIRED'`. É o que falta para
       * emitir a sessão depois do segundo fator (`issueLoginSession`).
       */
      pendingSession?: PendingLoginSession;
    }
  | {
      success: false;
      code: LoginAttemptReason;
      message: string;
      /**
       * Only set for LOGIN_TENANT_SELECTION_REQUIRED. The password was already
       * verified at this point, so listing the actor's own companies discloses
       * nothing they have not just proven they can access.
       */
      selectableTenants?: SelectableTenant[];
    };

export type PendingLoginSession = {
  userId: string;
  tenantId: string;
  companyIds: string[];
  allowedBusinessUnitIds: string[];
  role: string;
  allowedRoles: string[];
  /** Marca da senha conferida; quem conclui o login compara de novo depois de emitir a sessão. */
  credential?: string;
  metadata: AuthSessionMetadata;
};

/** F1-E3: decide se o login precisa do segundo fator antes de emitir a sessão. */
export type SecondFactorGate = {
  isRequired(userId: string): Promise<boolean>;
};

export type SelectableTenant = {
  id: string;
  slug: string;
  name: string;
};

export type LoginPolicyDecision =
  | { allowed: true }
  | {
      allowed: false;
      code: LoginAttemptReason;
      message: string;
    };

export type LoginPolicy = {
  evaluate(input: {
    email: string;
    password: string;
    recentFailures: number;
    user?: UserContext;
  }): LoginPolicyDecision;
};

export type AuthProvider = {
  resolveTenantId(input: Pick<LoginScopeInput, 'tenantSlug'> & {
    userId?: string;
    email?: string;
  }): Promise<string | undefined>;
  /**
   * Companies the user actively belongs to. Used to tell an ambiguous tenant
   * apart from having no membership at all, which otherwise surface as the same
   * dead end.
   */
  listSelectableTenants?(input: { userId: string }): Promise<SelectableTenant[]>;
  resolveCompanyId?(input: LoginScopeInput & {
    userId?: string;
    email?: string;
  }): Promise<string | undefined>;
};

export type AuthenticatedLoginContext = {
  user: UserContext;
  membership: MembershipContext;
};
