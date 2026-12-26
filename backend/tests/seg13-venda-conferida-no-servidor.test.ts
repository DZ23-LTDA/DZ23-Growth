import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { buildTestApp } from './helpers/app.js';
import { PRODUTO, companyId, fakeSaleV2Backend, shiftId, tenantId, terminalId } from './helpers/pos-sale-v2-fake.js';

import type { EffectiveAccess, PresetProfileKey } from '../shared/src/access-control.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';

/*
 * SEG-13: no caixa, preço, total, desconto e empresa valem pelo servidor; o corpo do pedido só propõe.
 * O item custa 5 000 centavos (1,5 × 3 333, meio-par). Dados SINTETICOS.
 */
const people = { 'dono-1': 'dono', 'caixa-1': 'operador_caixa' } as const satisfies Record<string, PresetProfileKey>;
type Person = keyof typeof people;

function accessOf(person: Person): EffectiveAccess {
  const preset = PRESET_PROFILES[people[person]];
  return {
    profileId: person, profileName: preset.name, isOwner: preset.isOwner,
    grants: preset.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

let close: (() => Promise<unknown>) | undefined;
afterEach(async () => { vi.restoreAllMocks(); await close?.(); close = undefined; });

async function pos(maxDiscountBp?: number) {
  const ids = Object.keys(people) as Person[];
  const fake = fakeSaleV2Backend({ shiftOwner: 'caixa-1', ...(maxDiscountBp === undefined ? {} : { maxDiscountBp }) });
  const context = await buildTestApp({}, {
    posV2Sales: { backend: fake.backend, tefProvider: null, audit: { record: async () => undefined }, requireModule: async () => undefined, salesSync: async () => true, ownerBusinessUnitIds: async () => [] },
    usersFallbackData: { users: ids.map((id) => ({ id, email: `${id}@exemplo.test`, status: 'active' as const, profile: { displayName: id }, createdAt: '2026-12-14T00:00:00.000Z', updatedAt: '2026-12-14T00:00:00.000Z' })) },
    membershipFallbackData: {
      tenantMemberships: ids.map((id) => ({ actorId: id, tenantId, role: 'operator', status: 'active' as const })),
      companyMemberships: ids.map((id) => ({ actorId: id, tenantId, companyId, role: 'manager', status: 'active' as const })),
    },
  });
  close = () => context.app.close();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => accessOf(request.actor!.id as Person));
  const post = async (person: Person, url: string, payload: Record<string, unknown>) => {
    const now = Math.floor(Date.now() / 1000);
    const claims: Partial<JwtClaimsPayload> = { tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ companyId, tenantId }] };
    const token = await new SignJWT(claims).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
      .setSubject(person).setIssuedAt(now).setExpirationTime(now + 3_600).sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
    const response = await context.app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${token}` }, payload });
    return { status: response.statusCode, body: response.json() as { data?: { sale?: Record<string, unknown> }; error?: { code?: string } } };
  };
  return { fake, post };
}

const cart = (line: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  terminalId, shiftId, items: [{ productId: PRODUTO, qtyMilli: 1500, unitPriceCents: 3333, discountCents: 0, ...line }], discountCents: 0, ...extra,
});
const sale = (paidCents: number, line: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  ...cart(line, extra), deviceId: randomUUID(), clientSaleId: randomUUID(), payments: [{ method: 'dinheiro', amountCents: paidCents }],
});

describe('SEG-13: venda do caixa conferida no servidor', () => {
  it('preço diferente do catálogo, pagamento menor que o total e campo calculado pela tela são recusados sem gravar', async () => {
    const { fake, post } = await pos();
    for (const [body, code] of [
      [sale(2, { unitPriceCents: 1 }), 'POS_PRODUCT_PRICE_MISMATCH'],
      [sale(100), 'POS_PAYMENTS_MISMATCH'],
      [sale(5000, {}, { totalCents: 1 }), 'VALIDATION_ERROR'],
      [sale(5000, {}, { companyId: 'company-2' }), 'VALIDATION_ERROR'],
      [sale(5000, {}, { tenantId: 'tenant_2' }), 'VALIDATION_ERROR'],
      [sale(5000, { discountCents: -100 }), 'VALIDATION_ERROR'],
      [sale(5000, { taxCents: 0 }), 'VALIDATION_ERROR'],
      // O preço aceito com aviso é só o da venda sem internet, que entra pela fila do aparelho; aqui o campo não existe.
      [sale(2, { unitPriceCents: 1 }, { offline: { soldAt: '2026-12-14T10:00:00.000Z' } }), 'VALIDATION_ERROR'],
    ] as const) {
      const response = await post('caixa-1', '/api/pos/v2/sales', body);
      expect(response.status, code).toBeGreaterThanOrEqual(400);
      expect(response.body.error?.code).toBe(code);
    }
    expect(fake.sales.size).toBe(0);
  });

  it('desconto acima do limite da empresa exige quem aprova, na linha, no cabeçalho ou somado, na prévia e na venda', async () => {
    const { fake, post } = await pos(1_000);
    for (const [paid, line, extra] of [
      [4000, { discountCents: 1000 }, {}],
      [4000, {}, { discountCents: 1000 }],
      [4400, { discountCents: 300 }, { discountCents: 300 }],
      [4499, { discountCents: 501 }, {}],
    ] as const) {
      for (const [url, body] of [['/api/pos/v2/sales/preview', cart(line, extra)], ['/api/pos/v2/sales', sale(paid, line, extra)]] as const) {
        const response = await post('caixa-1', url, body);
        expect([response.status, response.body.error?.code], url).toEqual([403, 'POS_DISCOUNT_APPROVAL_REQUIRED']);
      }
    }
    expect(fake.sales.size).toBe(0);
    // No limite exato passa; quem aprova descontos passa do limite.
    expect((await post('caixa-1', '/api/pos/v2/sales', sale(4500, { discountCents: 500 }))).status).toBe(201);
    expect((await post('dono-1', '/api/pos/v2/sales', sale(4000, { discountCents: 1000 }))).status).toBe(201);
  });

  it('empresa sem limite configurado continua como antes', async () => {
    const { post } = await pos();
    const response = await post('caixa-1', '/api/pos/v2/sales', sale(1000, { discountCents: 4000 }));
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    expect(response.body.data?.sale).toMatchObject({ totalCents: 1000 });
  });
});
