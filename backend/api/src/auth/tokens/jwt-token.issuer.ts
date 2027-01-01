import { SignJWT } from 'jose';
import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';

import { SessionPolicy } from '../sessions/index.js';

import type { JwtAuthConfig } from '../../security/index.js';
import type { TokenClaimsInput, TokenIssueInput, TokenIssueResult, TokenIssuer } from './token.types.js';

const REFRESH_PREFIX = 'dz23_rt_';
const REFRESH_BODY_LENGTH = 64;
const REFRESH_SEAL_LENGTH = 22;

export class JwtTokenIssuer implements TokenIssuer {
  private refreshKeyCache?: Buffer;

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

  /**
   * Corpo de 48 bytes mais um selo que liga o valor à sessão. O corpo é sorteado, menos quando o navegador identifica o
   * pedido: aí ele é calculado com a chave do servidor, e o mesmo pedido do mesmo aparelho chega sempre ao mesmo valor.
   */
  issueRefreshToken(input: TokenIssueInput): string {
    const sessionId = input.session.id;
    const { attemptId, ipHash, userAgentHash, presentedToken } = input.renewal ?? {};
    const body = (attemptId && ipHash && userAgentHash
      ? createHmac('sha512', this.refreshKey())
        .update(JSON.stringify(['renewal', sessionId, presentedToken, attemptId, ipHash, userAgentHash]), 'utf8').digest().subarray(0, 48)
      : randomBytes(48)).toString('base64url');
    return `${REFRESH_PREFIX}${body}${this.refreshSeal(sessionId, body)}`;
  }

  isRefreshTokenOf(sessionId: string, refreshToken: string): boolean {
    if (!refreshToken.startsWith(REFRESH_PREFIX) || refreshToken.length !== REFRESH_PREFIX.length + REFRESH_BODY_LENGTH + REFRESH_SEAL_LENGTH) return false;
    const body = refreshToken.slice(REFRESH_PREFIX.length, -REFRESH_SEAL_LENGTH);
    const seal = Buffer.from(refreshToken.slice(-REFRESH_SEAL_LENGTH), 'utf8');
    const expected = Buffer.from(this.refreshSeal(sessionId, body), 'utf8');
    return seal.length === expected.length && timingSafeEqual(seal, expected);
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

  private refreshSeal(sessionId: string, body: string): string {
    return createHmac('sha256', this.refreshKey()).update(JSON.stringify(['seal', sessionId, body]), 'utf8').digest().subarray(0, 16).toString('base64url');
  }

  /** Chave só das renovações: nunca é a que assina o acesso. */
  private refreshKey(): Buffer {
    this.refreshKeyCache ??= Buffer.from(hkdfSync('sha256', this.secret(), '', 'dz23-refresh-token-v1', 32));
    return this.refreshKeyCache;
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
