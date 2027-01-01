import type { AuthSession } from '../sessions/index.js';

export type TokenPair = {
  accessToken: string;
  refreshToken: string;
  sessionId: string;
  tokenType: 'Bearer';
  expiresIn: number;
  issued: true;
};

export type StructuralTokenPair = {
  accessToken?: never;
  refreshToken?: never;
  issued: false;
  /** F1-E3: `SECOND_FACTOR_REQUIRED` — senha certa, sessão só depois do código TOTP. */
  reason: 'TOKENS_NOT_IMPLEMENTED' | 'SECOND_FACTOR_REQUIRED';
};

export type TokenClaimsInput = {
  userId: string;
  tenantId: string;
  role: string;
  allowedRoles: string[];
  allowedCompanyIds: Array<{ companyId: string; tenantId: string }>;
  allowedBusinessUnitIds?: string[];
  sessionId: string;
  issuedAt: Date;
  expiresAt: Date;
  isPlatformActor?: boolean;
  isSystemActor?: boolean;
  authenticationMethods?: string[];
  authenticatedAt?: Date;
};

export type TokenIssueInput = {
  session: AuthSession;
  allowedRoles: string[];
  issuedAt?: Date;
  authenticationMethods?: string[];
  authenticatedAt?: Date;
  renewal?: RefreshRenewal;
};

/** O pedido que está sendo atendido. Com `attemptId` e aparelho, a renovação nova é sempre a mesma para o mesmo pedido. */
export type RefreshRenewal = {
  presentedToken: string;
  /** Segredo sorteado pelo navegador para o pedido; não viaja no cookie. */
  attemptId?: string;
  ipHash?: string;
  userAgentHash?: string;
};

export type TokenIssueResult =
  | {
      success: true;
      tokens: TokenPair;
      claims: Record<string, unknown>;
    }
  | {
      success: false;
      code: 'TOKEN_ISSUER_UNAVAILABLE' | 'TOKEN_ISSUE_FAILED';
      message: string;
    };

export type RefreshTokenInput = {
  sessionId: string;
  refreshToken: string;
};

export type TokenClaimsBuilder = {
  buildClaims(input: TokenClaimsInput): Record<string, unknown>;
};

export type TokenIssuer = TokenClaimsBuilder & {
  issueAccessToken(input: TokenIssueInput): Promise<string>;
  issueRefreshToken(input: TokenIssueInput): string;
  /** A renovação foi emitida aqui para esta sessão (não diz se ainda vale). */
  isRefreshTokenOf(sessionId: string, refreshToken: string): boolean;
  issueTokenPair(input: TokenIssueInput): Promise<TokenIssueResult>;
};
