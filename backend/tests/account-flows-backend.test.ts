import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';

import { Argon2PasswordVerifier, validateDz23Bearer } from '../api/src/auth/index.js';
import { JoseJwtAuthAdapter, createJwtAuthConfig } from '../api/src/security/index.js';
import { buildTestApp } from './helpers/app.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';

const claimToken = 'dz23-demo-claim-token-value-2026';
const secret = 'placeholder-jwt-secret-at-least-32-chars';
const issuer = 'dz23-auth-test';
const audience = 'dz23-api-test';

async function signedToken(
  payload: Partial<JwtClaimsPayload> = {},
  secretValue = secret,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);

  return new SignJWT({
    tenantId: 'tenant_1',
    role: 'manager',
    allowedRoles: ['manager'],
    allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }],
    ...payload,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(payload.sub ?? 'user-1')
    .setIssuedAt(payload.iat ?? now)
    .setExpirationTime(payload.exp ?? now + 3600)
    .sign(new TextEncoder().encode(secretValue));
}

describe('Backend official account flow contracts', () => {
  it('registers a pending user structurally without exposing password or hashes', async () => {
    const context = await buildTestApp();
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: `new-user-${Date.now()}@dz23.com.br`,
        password: 'register-passphrase',
        name: 'New User',
        tenantSlug: 'tenant-one',
        companySlug: 'company-one',
      },
    });
    const body = response.json();
    const serialized = JSON.stringify(body);

    expect(response.statusCode).toBe(200);
    expect(body).toMatchObject({
      success: true,
      data: {
        ok: true,
        user: {
          email: expect.stringContaining('@dz23.com.br'),
          name: 'New User',
          status: 'pending',
        },
      },
    });
    expect(serialized).not.toContain('register-passphrase');
    expect(serialized).not.toContain('passwordHash');
    expect(serialized).not.toContain('tokenHash');
    const credential = await context.credentials.getByUserId(body.data.user.userId);
    expect(credential).toBeDefined();
    expect(credential?.passwordHash).not.toBe('register-passphrase');

    await context.close();
  });

  it('answers an existing email like a new one and does not touch the account', async () => {
    const context = await buildTestApp();
    const before = await context.credentials.getByUserId('user-1');
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: 'user-1@dz23.com.br',
        password: 'register-passphrase',
        name: 'Existing User',
      },
    });
    const serialized = JSON.stringify(response.json());

    expect(response.statusCode).toBe(200);
    expect(response.json().data).toEqual({
      ok: true,
      user: { userId: expect.any(String), email: 'user-1@dz23.com.br', name: 'Existing User', status: 'pending' },
      tenant: null,
      company: null,
    });
    expect(serialized).not.toContain('user-1"');
    expect(await context.credentials.getByUserId('user-1')).toEqual(before);
    expect(await context.credentials.getByUserId(response.json().data.user.userId)).toBeUndefined();
    expect(serialized).not.toContain('register-passphrase');
    expect(serialized).not.toContain('passwordHash');

    await context.close();
  });

  it('returns a generic password reset request response for existing and missing emails', async () => {
    const context = await buildTestApp();
    const existing = await context.app.inject({
      method: 'POST',
      url: '/api/auth/password/reset/request',
      payload: { email: 'user-1@dz23.com.br' },
    });
    const missing = await context.app.inject({
      method: 'POST',
      url: '/api/auth/password/reset/request',
      payload: { email: 'missing@dz23.com.br' },
    });

    expect(existing.statusCode).toBe(200);
    expect(missing.statusCode).toBe(200);
    expect(existing.json().data).toEqual(missing.json().data);
    expect(JSON.stringify(existing.json())).not.toContain('tokenHash');

    await context.close();
  });

  it('rejects an invalid password reset token without leaking the token or password', async () => {
    const context = await buildTestApp();
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/auth/password/reset/confirm',
      payload: {
        token: 'invalid-reset-token-value-1234567890',
        password: 'new-reset-passphrase',
      },
    });
    const serialized = JSON.stringify(response.json());

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      success: false,
      code: 'AUTH_RESET_TOKEN_INVALID',
    });
    expect(serialized).not.toContain('invalid-reset-token-value');
    expect(serialized).not.toContain('new-reset-passphrase');
    expect(serialized).not.toContain('tokenHash');

    await context.close();
  });

  it('confirms a valid password reset by rotating the credential hash', async () => {
    const context = await buildTestApp();
    const verifier = new Argon2PasswordVerifier();
    const previousHash = await verifier.hashPassword('old-reset-passphrase');
    await context.credentials.savePasswordHash({
      userId: 'user-1',
      passwordHash: previousHash,
      passwordAlgorithm: 'argon2id',
      passwordVersion: 1,
      status: 'active',
    });
    const token = 'valid-reset-token-value-1234567890';
    await context.accountFlows.seedPasswordResetForTest({ token, userId: 'user-1' });

    const response = await context.app.inject({
      method: 'POST',
      url: '/api/auth/password/reset/confirm',
      payload: {
        token,
        password: 'new-reset-passphrase',
      },
    });
    const updated = await context.credentials.getByUserId('user-1');
    const serialized = JSON.stringify(response.json());

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      success: true,
      data: {
        ok: true,
        passwordUpdated: true,
      },
    });
    expect(updated?.passwordVersion).toBe(2);
    expect(updated?.passwordHash).not.toBe(previousHash);
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain('new-reset-passphrase');

    const replay = await context.app.inject({
      method: 'POST',
      url: '/api/auth/password/reset/confirm',
      payload: { token, password: 'replayed-reset-passphrase' },
    });
    expect(replay.statusCode).toBe(400);
    expect(replay.json()).toMatchObject({ success: false, code: 'AUTH_RESET_TOKEN_INVALID' });
    await expect(context.credentials.getByUserId('user-1')).resolves.toMatchObject({ passwordVersion: 2 });

    await context.close();
  });

  it('rejects an expired password reset token without rotating credentials', async () => {
    const context = await buildTestApp();
    const verifier = new Argon2PasswordVerifier();
    const previousHash = await verifier.hashPassword('old-reset-passphrase');
    await context.credentials.savePasswordHash({
      userId: 'user-1',
      passwordHash: previousHash,
      passwordAlgorithm: 'argon2id',
      passwordVersion: 1,
      status: 'active',
    });
    const token = 'expired-reset-token-value-1234567890';
    await context.accountFlows.seedPasswordResetForTest({
      token,
      userId: 'user-1',
      expiresAt: new Date(Date.now() - 1000),
    });

    const response = await context.app.inject({
      method: 'POST',
      url: '/api/auth/password/reset/confirm',
      payload: {
        token,
        password: 'new-reset-passphrase',
      },
    });
    const updated = await context.credentials.getByUserId('user-1');

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      success: false,
      code: 'AUTH_RESET_TOKEN_INVALID',
    });
    expect(updated?.passwordVersion).toBe(1);
    expect(updated?.passwordHash).toBe(previousHash);

    await context.close();
  });

  it('requests OTP publicly and verifies OTP through backend use case state', async () => {
    const context = await buildTestApp();
    const email = `otp-${Date.now()}@dz23.com.br`;
    const request = await context.app.inject({
      method: 'POST',
      url: '/api/auth/otp/request',
      payload: { email, purpose: 'login' },
    });
    const code = '123456';

    await context.accountFlows.seedOtpForTest({ email, purpose: 'login', code });

    const verify = await context.app.inject({
      method: 'POST',
      url: '/api/auth/otp/verify',
      payload: { email, purpose: 'login', code },
    });
    const serialized = JSON.stringify(request.json()) + JSON.stringify(verify.json());

    expect(request.statusCode).toBe(200);
    expect(request.json()).toMatchObject({
      success: true,
      data: {
        accepted: true,
        delivery: 'out_of_band',
      },
    });
    expect(verify.statusCode).toBe(200);
    expect(verify.json()).toMatchObject({
      success: true,
      data: {
        ok: true,
        verified: true,
      },
    });
    expect(JSON.stringify(request.json())).not.toContain(code);
    expect(serialized).not.toContain('tokenHash');

    const replay = await context.app.inject({
      method: 'POST',
      url: '/api/auth/otp/verify',
      payload: { email, purpose: 'login', code },
    });
    expect(replay.statusCode).toBe(400);
    expect(replay.json()).toMatchObject({ success: false, code: 'AUTH_OTP_INVALID' });

    await context.close();
  });

  it('rate limits OTP verification attempts without exposing OTP hashes', async () => {
    const context = await buildTestApp();
    const email = `otp-limit-${Date.now()}@dz23.com.br`;
    await context.accountFlows.seedOtpForTest({ email, purpose: 'login', code: '123456' });

    let response = await context.app.inject({
      method: 'POST',
      url: '/api/auth/otp/verify',
      payload: { email, purpose: 'login', code: '000000' },
    });
    for (let index = 0; index < 5; index += 1) {
      response = await context.app.inject({
        method: 'POST',
        url: '/api/auth/otp/verify',
        payload: { email, purpose: 'login', code: '000000' },
      });
    }
    const serialized = JSON.stringify(response.json());

    expect(response.statusCode).toBe(429);
    expect(response.json()).toMatchObject({
      success: false,
      code: 'AUTH_OTP_RATE_LIMITED',
    });
    expect(serialized).not.toContain('123456');
    expect(serialized).not.toContain('otpHash');

    await context.close();
  });

  it('previews and accepts a claim token without exposing token hashes', async () => {
    const context = await buildTestApp();
    await context.accountFlows.seedClaimForTest({
      token: claimToken,
      tenantId: 'tenant_1',
      companyId: 'company-1',
      companyName: 'Company One',
    });
    const preview = await context.app.inject({
      method: 'GET',
      url: `/api/claims/${claimToken}/preview`,
    });
    const accept = await context.app.inject({
      method: 'POST',
      url: `/api/claims/${claimToken}/accept`,
      payload: {
        email: `claim-${Date.now()}@dz23.com.br`,
        password: 'claim-passphrase',
        acceptTerms: true,
      },
    });
    const serialized = JSON.stringify(preview.json()) + JSON.stringify(accept.json());

    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({
      success: true,
      data: {
        ok: true,
        claim: {
          companyId: 'company-1',
          companyName: 'Company One',
        },
      },
    });
    expect(accept.statusCode).toBe(200);
    expect(accept.json()).toMatchObject({
      success: true,
      data: {
        ok: true,
        accepted: true,
        tenantId: 'tenant_1',
        companyId: 'company-1',
      },
    });
    expect(serialized).not.toContain('claim-passphrase');
    expect(serialized).not.toContain('tokenHash');

    await context.close();
  });

  it('does not auto-provision the former repository-known structural claim', async () => {
    const context = await buildTestApp();
    const response = await context.app.inject({
      method: 'GET',
      url: `/api/claims/${claimToken}/preview`,
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({
      success: false,
      code: 'CLAIM_TOKEN_INVALID',
    });

    await context.close();
  });

  it('validates Sofia Bearer using real JWT signature checks', async () => {
    const context = await buildTestApp();
    const jwt = new JoseJwtAuthAdapter(createJwtAuthConfig(context.config));
    const valid = await signedToken();
    const validResult = await validateDz23Bearer(`Bearer ${valid}`, jwt);
    const invalidResult = await validateDz23Bearer(
      `Bearer ${await signedToken({}, 'wrong-signing-secret')}`,
      jwt,
    );
    const missingResult = await validateDz23Bearer(undefined, jwt);

    expect(validResult).toMatchObject({
      ok: true,
      claims: {
        userId: 'user-1',
        tenantId: 'tenant_1',
        role: 'manager',
      },
    });
    expect(invalidResult).toMatchObject({
      ok: false,
      code: 'SOFIA_BEARER_INVALID',
    });
    expect(missingResult).toMatchObject({
      ok: false,
      code: 'SOFIA_BEARER_REQUIRED',
    });
    expect(JSON.stringify(invalidResult)).not.toContain('wrong-signing-secret');
    expect(JSON.stringify(invalidResult)).not.toContain(valid);

    await context.close();
  });
});
