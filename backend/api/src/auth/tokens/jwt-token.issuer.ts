import { SignJWT } from 'jose';
import { randomBytes } from 'node:crypto';

import { SessionPolicy } from '../sessions/index.js';

import type { JwtAuthConfig } from '../../security/index.js';
import type { TokenClaimsInput, TokenIssueInput, TokenIssueResult, TokenIssuer } from './token.types.js';

export class JwtTokenIssuer implements TokenIssuer {
  constructor(
    private readonly config: JwtAuthConfig,
    private readonly policy = new SessionPolicy(),
  ) {}

  buildClaims(input: TokenClaimsInput): Record<string, unknown> {
    const isPlatformActor = input.isPlatformActor ?? isSpecialActor(input.role, input.allowedRoles, 'platform_owner');
    const isSystemActor = input.isSystemActor ?? isSpecialActor(input.role, input.allowedRoles, 'system');

    return {
      sub: input.userId,
      tenantId: input.tenantId,
      role: input.role,
      allowedRoles: input.allowedRoles,
      allowedCompanyIds: input.allowedCompanyIds,
      allowedBusinessUnitIds: [...(input.allowedBusinessUnitIds ?? [])],
      sessionId: input.sessionId,
      ...(isPlatformActor ? { isPlatformActor: true } : {}),
      ...(isSystemActor ? { isSystemActor: true } : {}),
      ...(input.authenticationMethods?.length ? { amr: [...new Set(input.authenticationMethods)] } : {}),
      ...(input.authenticatedAt ? { auth_time: Math.floor(input.authenticatedAt.getTime() / 1000) } : {}),
      iat: Math.floor(input.issuedAt.getTime() / 1000),
      exp: Math.floor(input.expiresAt.getTime() / 1000),
    };
  }

  async issueAccessToken(input: TokenIssueInput): Promise<string> {
    const issuedAt = input.issuedAt ?? new Date();
    const expiresAt = this.policy.accessTokenExpiresAt(issuedAt);
    const claims = this.buildClaims({
      userId: input.session.userId,
      tenantId: input.session.tenantId,
      role: input.session.role,
      allowedRoles: input.allowedRoles,
      allowedCompanyIds: input.session.companyIds.map((companyId) => ({
        companyId,
        tenantId: input.session.tenantId,
      })),
      allowedBusinessUnitIds: [...(input.session.allowedBusinessUnitIds ?? [])],
      sessionId: input.session.id,
      issuedAt,
      expiresAt,
      ...(input.authenticationMethods ? { authenticationMethods: input.authenticationMethods } : {}),
      ...(input.authenticatedAt ? { authenticatedAt: input.authenticatedAt } : {}),
    });

    return new SignJWT(claims)
      .setProtectedHeader({ alg: this.algorithm() })
      .setIssuer(this.config.issuer)
      .setAudience(this.config.audience)
      .setSubject(input.session.userId)
      .setIssuedAt(Math.floor(issuedAt.getTime() / 1000))
      .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
      .sign(this.secret());
  }

  issueRefreshToken(_input: TokenIssueInput): string {
    return `dz23_rt_${randomBytes(48).toString('base64url')}`;
  }

  async issueTokenPair(input: TokenIssueInput): Promise<TokenIssueResult> {
    try {
      const accessToken = await this.issueAccessToken(input);
      const issuedAt = input.issuedAt ?? new Date();

      return {
        success: true,
        tokens: {
          accessToken,
          refreshToken: this.issueRefreshToken(input),
          sessionId: input.session.id,
          tokenType: 'Bearer',
          expiresIn: this.policy.config.accessTokenTtlSeconds,
          issued: true,
        },
        claims: this.buildClaims({
          userId: input.session.userId,
          tenantId: input.session.tenantId,
          role: input.session.role,
          allowedRoles: input.allowedRoles,
          allowedCompanyIds: input.session.companyIds.map((companyId) => ({
            companyId,
            tenantId: input.session.tenantId,
          })),
          allowedBusinessUnitIds: [...(input.session.allowedBusinessUnitIds ?? [])],
          sessionId: input.session.id,
          issuedAt,
          expiresAt: this.policy.accessTokenExpiresAt(issuedAt),
          ...(input.authenticationMethods ? { authenticationMethods: input.authenticationMethods } : {}),
          ...(input.authenticatedAt ? { authenticatedAt: input.authenticatedAt } : {}),
        }),
      };
    } catch {
      return {
        success: false,
        code: 'TOKEN_ISSUE_FAILED',
        message: 'Token issue failed.',
      };
    }
  }

  private algorithm(): string {
    return this.config.allowedAlgorithms[0] ?? 'HS256';
  }

  private secret(): Uint8Array {
    return typeof this.config.secret === 'string'
      ? new TextEncoder().encode(this.config.secret)
      : this.config.secret;
  }
}

function isSpecialActor(role: string, allowedRoles: string[], specialRole: string): boolean {
  return role === specialRole && allowedRoles.includes(specialRole);
}
