import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';

import {
  DefaultAuthContextProvider,
  JoseJwtAuthAdapter,
  RbacPolicyEvaluator,
  createJwtAuthConfig,
} from '../api/src/security/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { validEnv } from './helpers/env.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';

const secret = 'placeholder-jwt-secret-at-least-32-chars';
const issuer = 'dz23-auth-test';
const audience = 'dz23-api-test';
const now = Math.floor(Date.now() / 1000);

function adapter(overrides: Partial<ReturnType<typeof createJwtAuthConfig>> = {}): JoseJwtAuthAdapter {
  return new JoseJwtAuthAdapter({
    secret,
    issuer,
    audience,
    allowedAlgorithms: ['HS256'],
    clockToleranceSeconds: 0,
    ...overrides,
  });
}

async function token(
  payload: Partial<JwtClaimsPayload> = {},
  options: { alg?: string; secretValue?: string } = {},
): Promise<string> {
  return new SignJWT({
    tenantId: 'tenant_1',
    role: 'manager',
    allowedRoles: ['manager'],
    allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }],
    ...payload,
  })
    .setProtectedHeader({ alg: options.alg ?? 'HS256' })
    .setIssuer(payload.iss ?? issuer)
    .setAudience(payload.aud ?? audience)
    .setSubject(payload.sub ?? 'user-1')
    .setIssuedAt(payload.iat ?? now)
    .setExpirationTime(payload.exp ?? now + 3600)
    .sign(new TextEncoder().encode(options.secretValue ?? secret));
}

describe('JwtAuthAdapter', () => {
  it('validates a signed token', async () => {
    const signed = await token();
    const result = await adapter().validateToken(signed);

    expect(result).toMatchObject({
      valid: true,
      authClaims: {
        userId: 'user-1',
        tenantId: 'tenant_1',
        role: 'manager',
        allowedRoles: ['manager'],
      },
    });
  });

  it('rejects expired token', async () => {
    const signed = await token({ exp: now - 1 });

    await expect(adapter().validateToken(signed)).resolves.toMatchObject({
      valid: false,
      errorCode: 'JWT_EXPIRED',
    });
  });

  it('rejects invalid issuer', async () => {
    const signed = await token({ iss: 'other-issuer' });

    await expect(adapter().validateToken(signed)).resolves.toMatchObject({
      valid: false,
      errorCode: 'JWT_ISSUER_INVALID',
    });
  });

  it('rejects invalid audience', async () => {
    const signed = await token({ aud: 'other-audience' });

    await expect(adapter().validateToken(signed)).resolves.toMatchObject({
      valid: false,
      errorCode: 'JWT_AUDIENCE_INVALID',
    });
  });

  it('rejects algorithm outside allowlist', async () => {
    const signed = await token({}, { alg: 'HS384' });

    await expect(adapter().validateToken(signed)).resolves.toMatchObject({
      valid: false,
      errorCode: 'JWT_ALGORITHM_INVALID',
    });
  });

  it('rejects alg none token', async () => {
    const noneToken = [
      Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url'),
      Buffer.from(JSON.stringify({ sub: 'user-1' })).toString('base64url'),
      '',
    ].join('.');

    await expect(adapter().validateToken(noneToken)).resolves.toMatchObject({
      valid: false,
      errorCode: 'JWT_ALGORITHM_INVALID',
    });
  });

  it('rejects token without tenantId', async () => {
    const signed = await token({ tenantId: undefined });

    await expect(adapter().validateToken(signed)).resolves.toMatchObject({
      valid: false,
      errorCode: 'JWT_TENANT_REQUIRED',
    });
  });

  it('rejects token without allowedRoles', async () => {
    const signed = await token({ allowedRoles: undefined });

    await expect(adapter().validateToken(signed)).resolves.toMatchObject({
      valid: false,
      errorCode: 'JWT_ALLOWED_ROLES_REQUIRED',
    });
  });

  it('rejects platform_owner without platform claim through AuthContextProvider', async () => {
    const signed = await token({
      role: 'platform_owner',
      allowedRoles: ['platform_owner'],
      isPlatformActor: false,
    });
    const result = await adapter().validateToken(signed);
    const provider = new DefaultAuthContextProvider();

    expect(result.valid).toBe(true);
    expect(() => provider.fromClaims(result.authClaims!, new Date(now * 1000))).toThrow(/platform_owner/u);
  });

  it('rejects system without system claim through AuthContextProvider', async () => {
    const signed = await token({
      role: 'system',
      allowedRoles: ['system'],
      isSystemActor: false,
    });
    const result = await adapter().validateToken(signed);
    const provider = new DefaultAuthContextProvider();

    expect(result.valid).toBe(true);
    expect(() => provider.fromClaims(result.authClaims!, new Date(now * 1000))).toThrow(/system/u);
  });

  it('converts payload to AuthClaims and AuthenticatedActor', async () => {
    const signed = await token();
    const jwt = adapter();
    const result = await jwt.validateToken(signed);
    const provider = new DefaultAuthContextProvider();
    const context = provider.fromClaims(result.authClaims!, new Date(now * 1000));
    const actor = provider.toAuthenticatedActor(context);

    expect(actor).toMatchObject({
      id: 'user-1',
      role: 'manager',
      tenantId: 'tenant_1',
      companyId: 'company-1',
      companyIds: ['company-1'],
    });
  });

  it('generated actor works with RBAC evaluator', async () => {
    const signed = await token();
    const result = await adapter().validateToken(signed);
    const provider = new DefaultAuthContextProvider();
    const actor = provider.toAuthenticatedActor(provider.fromClaims(result.authClaims!, new Date(now * 1000)));
    const decision = new RbacPolicyEvaluator().evaluate(actor, 'sofia:forget:customer', {
      tenantId: 'tenant_1',
      companyId: 'company-1',
    });

    expect(decision.allowed).toBe(true);
  });

  it('does not leak raw token in errors', async () => {
    const signed = await token({}, { secretValue: 'different-placeholder-jwt-secret-value' });
    const result = await adapter().validateToken(signed);
    const serialized = JSON.stringify(result);

    expect(result.valid).toBe(false);
    expect(serialized).not.toContain(signed);
    expect(serialized).not.toContain('different-placeholder-jwt-secret-value');
  });

  it('creates config from ConfigService', () => {
    const config = createJwtAuthConfig(ConfigService.fromEnv(validEnv()));

    expect(config).toMatchObject({
      issuer: 'dz23-auth-test',
      audience: 'dz23-api-test',
      allowedAlgorithms: ['HS256'],
      clockToleranceSeconds: 30,
    });
  });
});
