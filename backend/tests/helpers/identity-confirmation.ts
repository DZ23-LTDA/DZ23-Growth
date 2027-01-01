import { decodeJwt, SignJWT } from 'jose';

import { base32Decode, hotp, totpServiceFor } from '../../api/src/auth/totp/index.js';

import type { FastifyInstance } from 'fastify';
import type { JwtClaimsPayload } from '../../api/src/security/index.js';

/** Rotas que pedem confirmação recente de identidade: chave de integração e certificado. */
export function needsIdentityConfirmation(method: string, url: string): boolean {
  return method !== 'GET' && /^\/api\/(developer\/api-keys|fiscal\/(certificate|v2\/certificates))(\/|\?|$)/u.test(url);
}

const confirmed = new WeakMap<FastifyInstance, Map<string, Promise<string>>>();
let address = 0;

/**
 * A mesma pessoa do token recebido, com a identidade confirmada pelo caminho do produto: sessão aberta, segundo fator
 * ligado e POST /api/auth/step-up/code. Um por pessoa e papel em cada app de teste.
 */
export function confirmedToken(app: FastifyInstance, token: string): Promise<string> {
  const claims = decodeJwt<JwtClaimsPayload>(token);
  const key = JSON.stringify([claims.sub, claims.tenantId, claims.role, claims.allowedCompanyIds]);
  const known = confirmed.get(app) ?? new Map<string, Promise<string>>();
  confirmed.set(app, known);
  const found = known.get(key) ?? confirm(app, claims);
  known.set(key, found);
  return found;
}

async function confirm(app: FastifyInstance, claims: ReturnType<typeof decodeJwt<JwtClaimsPayload>>): Promise<string> {
  const userId = claims.sub!;
  const session = await app.sessions.createSession({
    userId, tenantId: claims.tenantId!, companyIds: (claims.allowedCompanyIds ?? []).map((company) => typeof company === 'string' ? company : company.companyId),
    allowedBusinessUnitIds: [], role: claims.role!, metadata: {}, expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  const config = app.config;
  const token = await new SignJWT({ ...claims, sessionId: session.id }).setProtectedHeader({ alg: 'HS256' })
    .sign(new TextEncoder().encode(config.get('JWT_SECRET')));
  const response = await app.inject({
    method: 'POST', url: '/api/auth/step-up/code', payload: { code: await secondFactorCode(app, userId) },
    remoteAddress: `10.12.${Math.floor((address += 1) / 250)}.${(address % 250) + 1}`,
    headers: { authorization: `Bearer ${token}`, origin: config.get('APP_PUBLIC_URL') },
  });
  if (response.statusCode !== 200) throw new Error(`Confirmação de identidade recusada no teste: ${response.statusCode} ${response.body}`);
  return (response.json() as { data: { accessToken: string } }).data.accessToken;
}

/** Liga o aplicativo autenticador da pessoa e devolve um código que ainda vale. */
async function secondFactorCode(app: FastifyInstance, userId: string): Promise<string> {
  const service = totpServiceFor(app);
  if (await service.isEnabled(userId)) await service.reset(userId);
  const { otpauthUrl } = await service.beginSetup(userId, `${userId}@exemplo.test`);
  const secret = base32Decode(new URL(otpauthUrl).searchParams.get('secret') ?? '');
  const { recoveryCodes } = await service.confirmSetup(userId, hotp(secret, Math.floor(Date.now() / 30_000)));
  return recoveryCodes[0]!;
}
