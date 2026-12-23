import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';

import { buildTestApp as buildTestAppBase } from './helpers/app.js';
import { evolutionJaExistia } from './helpers/cliente-escreveu.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

// F0-G (DEC-65): escrita no inbox e envio de WhatsApp exigem licença válida (sem ela: 402
// BILLING_LICENSE_REQUIRED, coberto em inbox-license-dec65.test.ts). Estes contratos rodam com plano Business.
const buildTestApp: typeof buildTestAppBase = (overrides = {}, options = {}) =>
  buildTestAppBase(overrides, { billing: cobrancaComPlano('business', 'tenant_1', 'company-1'), ...options });
import type { JwtClaimsPayload } from '../api/src/security/index.js';

const secret = 'placeholder-jwt-secret-at-least-32-chars';
async function token(payload: Partial<JwtClaimsPayload> = {}): Promise<string> {
  return new SignJWT({ tenantId: 'tenant_1', role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }], ...payload })
    .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
    .setSubject(payload.sub ?? 'user-1').setIssuedAt().setExpirationTime('1h')
    .sign(new TextEncoder().encode(secret));
}

describe('WhatsApp tenant outbound API', () => {
  it('requires authentication before evaluating delivery', async () => {
    const context = await buildTestApp();
    try {
      const response = await context.app.inject({ method: 'POST', url: '/api/whatsapp/test-message', payload: { to: '+5561999999999', text: 'Teste' } });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ success: false, code: 'AUTH_REQUIRED' });
    } finally { await context.close(); }
  });

  it('R-F7-01: explicit Meta delivery needs the company own connection', async () => {
    const context = await buildTestApp();
    try {
      const response = await context.app.inject({
        method: 'POST', url: '/api/whatsapp/test-message', headers: { authorization: `Bearer ${await token()}` },
        payload: { provider: 'meta_whatsapp', to: '+5561999999999', text: 'Teste' },
      });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: 'WHATSAPP_CONNECTION_REQUIRED' });
    } finally { await context.close(); }
  });

  it('uses only Evolution when no explicit tenant provider is supplied', async () => {
    const context = await buildTestApp({ WHATSAPP_ACCESS_TOKEN: 'placeholder-meta-token', WHATSAPP_PHONE_NUMBER_ID: 'official-support-only' });
    evolutionJaExistia(context.app); // F7-B1 (R-F7-38): a empresa já usava a Evolution.
    try {
      const response = await context.app.inject({ method: 'POST', url: '/api/whatsapp/test-message', headers: { authorization: `Bearer ${await token()}` }, payload: { to: '+5561999999999', text: 'Teste' } });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ data: { provider: 'evolution', status: 'skipped', reasonCode: 'EVOLUTION_TENANT_INSTANCE_NOT_CONNECTED' } });
    } finally { await context.close(); }
  });

  it('does not fall back to the process-wide Evolution instance when the company has none', async () => {
    const context = await buildTestApp({
      EVOLUTION_URL: 'https://evolution.example.test',
      EVOLUTION_API_KEY: 'placeholder-evolution-key',
      EVOLUTION_INSTANCE_DEFAULT: 'dz23-test-instance',
    });
    evolutionJaExistia(context.app);
    try {
      const response = await context.app.inject({
        method: 'POST',
        url: '/api/whatsapp/test-message',
        headers: { authorization: `Bearer ${await token()}` },
        payload: { to: '+5561999999999', text: 'Teste' },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        data: { provider: 'evolution', status: 'skipped', reasonCode: 'EVOLUTION_TENANT_INSTANCE_NOT_CONNECTED' },
      });
    } finally { await context.close(); }
  });

  it('requires write permission for a tenant delivery request', async () => {
    const context = await buildTestApp();
    try {
      const response = await context.app.inject({ method: 'POST', url: '/api/whatsapp/test-message', headers: { authorization: `Bearer ${await token({ role: 'viewer', allowedRoles: ['viewer'] })}` }, payload: { to: '+5561999999999', text: 'Nao autorizado' } });
      expect(response.statusCode).toBe(403);
    } finally { await context.close(); }
  });
});
