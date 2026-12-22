import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { defaultOperationRuleId } from '../api/src/fiscal/profile/index.js';
import { SalesApiError } from '../api/src/sales/sales.service.js';
import { ServiceOrderBillingError } from '../api/src/service-orders/billing/index.js';
import { ServiceOrderError } from '../api/src/service-orders/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestToken, errorCode } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { createFaturamentoMemoria } from './helpers/service-order-faturamento-memoria.js';

import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditSink } from '../api/src/audit-trail/index.js';
import type { ServiceOrderItemInput } from '../api/src/service-orders/index.js';
import type { FaturamentoMemoria } from './helpers/service-order-faturamento-memoria.js';

/*
 * F5-J2-FIX (defeito real do e2e da J2): a venda nascida do faturamento da OS ficava SEM natureza da operação; com as regras
 * padrão (duas regras normais de NF-e: "Venda de mercadoria" e "Venda de produção própria") a prévia da NF-e da peça recusava
 * ("Há mais de uma regra de operação de NF-e: escolha a natureza de operação na venda") e a venda confirmada não tinha onde
 * escolher (e travava depois da NFS-e autorizada). Correção na origem: no faturamento, a pessoa escolhe a "Natureza da
 * operação da peça" (regra NORMAL de NF-e vigente da empresa), a escolha entra no previewHash e a venda nasce com ela.
 *
 * O que a venda grava (a mesma coluna que a tela de Vendas preenche): `fiscalOperationNature` = nome da regra; e
 * `fiscalOperationRuleId` SÓ quando a OS não tem serviço — o compositor da nota usa a regra escolhida por id para TODOS os
 * modelos, e uma regra de NF-e gravada por id recusaria a NFS-e dos serviços ("é de NF-e; para NFS-e, escolha…"). Pelo nome,
 * a NF-e acha a regra escolhida e a NFS-e continua na única regra de NFS-e.
 */
const scope = { tenantId: 'inquilino-j2os', companyId: 'empresa-j2os' };
const otherScope = { tenantId: 'inquilino-j2os', companyId: 'empresa-j2os-outra' };
let env: FaturamentoMemoria;
let seq = 0;
const key = (label: string) => `chave-j2os-${label}-${String(++seq).padStart(4, '0')}`;

type Failure = { code?: string; status?: number; details?: Record<string, unknown>; message?: string };
async function errorOf(promise: Promise<unknown>): Promise<Failure> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ServiceOrderError || error instanceof ServiceOrderBillingError || error instanceof SalesApiError) {
      return { code: error.code, status: error.statusCode, details: error.details, message: error.message };
    }
    throw error;
  }
  return { code: 'NO_ERROR' };
}

let customer = '';
let piece = '';
let service = '';

const MERCADORIA = () => defaultOperationRuleId(env.scope, 'venda_mercadoria');
const PRODUCAO = () => defaultOperationRuleId(env.scope, 'venda_producao_propria');

const mixed = (): ServiceOrderItemInput[] => [
  { kind: 'peca', productId: piece, description: 'Rolamento SINTETICO', qtyMilli: 2000, unitPriceCents: 2500, discountCents: 500, locationId: env.location },
  { kind: 'servico', productId: service, description: 'Revisão SINTETICO', qtyMilli: 1000, unitPriceCents: 15_000 },
];
const piecesOnly = (): ServiceOrderItemInput[] => [mixed()[0]!];
const servicesOnly = (): ServiceOrderItemInput[] => [mixed()[1]!];

async function concludedOrder(items: ServiceOrderItemInput[] = mixed()) {
  const ctx = env.ctx();
  const { order } = await env.module.orders.open(ctx, { customerPartyId: customer, technicianMemberId: 'tecnico-1', reportedIssue: 'Não liga SINTETICO', items }, key('abrir'));
  env.linkOrder(order);
  await env.module.orders.transition(ctx, order.id, 'em_execucao');
  await env.module.orders.transition(ctx, order.id, 'aguardando_aceite');
  return (await env.module.orders.transition(ctx, order.id, 'concluida')).order;
}

async function setupCompany(targetScope: { tenantId: string; companyId: string }) {
  env = await createFaturamentoMemoria(targetScope);
  customer = await env.customer();
  piece = await env.catalogItem('produto', 'Rolamento', 2500);
  await env.seedStock({ productId: piece, locationId: env.location, qtyMilli: 10_000, valueCents: 10_000 });
  service = await env.catalogItem('servico', 'Hora técnica', 12_000);
  await env.module.orders.updateSettings(env.ctx(), { acceptanceRequired: false });
}

const saleOf = async (id: string) => (await env.sales.get(env.scope, id))!;
const fiscalOf = async (id: string) => {
  const sale = await saleOf(id);
  return { nature: sale.fiscalOperationNature ?? null, ruleId: sale.fiscalOperationRuleId ?? null };
};

describe('F5-J2-FIX: natureza da operação da peça no faturamento da OS (serviço, em memória)', () => {
  beforeEach(async () => {
    await setupCompany(scope);
  });

  it('regras padrão (duas de NF-e): a prévia lista as naturezas de NF-e e pede a escolha; sem escolha não fatura (422, nada gravado)', async () => {
    await env.installDefaultRules();
    const order = await concludedOrder();
    const preview = await env.billing.preview(env.ctx('financeiro-1'), order.id);
    expect(preview.productFiscalOperation).toEqual({
      required: true, chosen: null,
      options: [{ id: PRODUCAO(), name: 'Venda de produção própria' }, { id: MERCADORIA(), name: 'Venda de mercadoria' }]
        .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR') || a.id.localeCompare(b.id)),
    });
    const refused = await errorOf(env.billing.bill(env.ctx('financeiro-1'), order.id, { previewHash: preview.previewHash, idempotencyKey: key('faturar') }));
    expect(refused).toMatchObject({ code: 'SERVICE_ORDER_BILLING_FISCAL_RULE_REQUIRED', status: 422 });
    expect(refused.message).toContain('Natureza da operação da peça');
    expect((await env.sales.list(env.scope, { kind: 'venda' })).total).toBe(0);
    expect((await env.module.orders.get(env.ctx(), order.id)).status).toBe('concluida');
  });

  it('a escolha vai para a venda: OS com peça e serviço grava a natureza pelo nome (sem o id, para a NFS-e dos serviços seguir)', async () => {
    await env.installDefaultRules();
    const order = await concludedOrder();
    const preview = await env.billing.preview(env.ctx('financeiro-1'), order.id, undefined, { fiscalOperationRuleId: PRODUCAO() });
    expect(preview.productFiscalOperation).toMatchObject({ required: true, chosen: { id: PRODUCAO(), name: 'Venda de produção própria' } });
    const result = await env.billing.bill(env.ctx('financeiro-1'), order.id, {
      previewHash: preview.previewHash, idempotencyKey: key('faturar'), fiscalOperationRuleId: PRODUCAO(),
    });
    expect(result.replayed).toBe(false);
    expect(await fiscalOf(result.sale.id)).toEqual({ nature: 'Venda de produção própria', ruleId: null });
  });

  it('OS só com peça: a venda grava a regra escolhida (id) e o nome, como a venda feita pela tela de Vendas', async () => {
    await env.installDefaultRules();
    const order = await concludedOrder(piecesOnly());
    const preview = await env.billing.preview(env.ctx('financeiro-1'), order.id, undefined, { fiscalOperationRuleId: MERCADORIA().toUpperCase() });
    const result = await env.billing.bill(env.ctx('financeiro-1'), order.id, {
      previewHash: preview.previewHash, idempotencyKey: key('faturar'), fiscalOperationRuleId: MERCADORIA().toUpperCase(),
    });
    expect(await fiscalOf(result.sale.id)).toEqual({ nature: 'Venda de mercadoria', ruleId: MERCADORIA() });
  });

  it('regra de outra empresa, de NFS-e, de devolução ou inexistente: 422 SERVICE_ORDER_BILLING_FISCAL_RULE_INVALID (sem revelar), na prévia e no faturar', async () => {
    await env.installDefaultRules();
    await env.installDefaultRules(otherScope);
    const order = await concludedOrder();
    const foreign = defaultOperationRuleId(otherScope, 'venda_mercadoria');
    const nfse = defaultOperationRuleId(env.scope, 'prestacao_servico');
    const devolucao = defaultOperationRuleId(env.scope, 'devolucao_venda');
    const missing = '44444444-4444-4444-8444-444444444444';
    const valid = await env.billing.preview(env.ctx('financeiro-1'), order.id, undefined, { fiscalOperationRuleId: MERCADORIA() });
    const failures: Failure[] = [];
    for (const id of [foreign, nfse, devolucao, missing]) {
      failures.push(await errorOf(env.billing.preview(env.ctx('financeiro-1'), order.id, undefined, { fiscalOperationRuleId: id })));
      failures.push(await errorOf(env.billing.bill(env.ctx('financeiro-1'), order.id, { previewHash: valid.previewHash, idempotencyKey: key('alheia'), fiscalOperationRuleId: id })));
    }
    for (const failure of failures) expect(failure).toMatchObject({ code: 'SERVICE_ORDER_BILLING_FISCAL_RULE_INVALID', status: 422 });
    // A mensagem é a MESMA para a regra alheia e a inexistente (não revela que existe em outra empresa).
    expect(new Set([failures[0]!.message, failures[6]!.message]).size).toBe(1);
    expect(JSON.stringify(failures)).not.toContain(foreign);
    expect((await env.sales.list(env.scope, { kind: 'venda' })).total).toBe(0);
  });

  it('a escolha entra no previewHash: prévia com uma natureza e faturar com outra → 409 SERVICE_ORDER_PREVIEW_STALE; nada gravado', async () => {
    await env.installDefaultRules();
    const order = await concludedOrder();
    const withMercadoria = await env.billing.preview(env.ctx('financeiro-1'), order.id, undefined, { fiscalOperationRuleId: MERCADORIA() });
    const withProducao = await env.billing.preview(env.ctx('financeiro-1'), order.id, undefined, { fiscalOperationRuleId: PRODUCAO() });
    expect(withMercadoria.previewHash).not.toBe(withProducao.previewHash);
    expect(await errorOf(env.billing.bill(env.ctx('financeiro-1'), order.id, {
      previewHash: withMercadoria.previewHash, idempotencyKey: key('faturar'), fiscalOperationRuleId: PRODUCAO(),
    }))).toMatchObject({ code: 'SERVICE_ORDER_PREVIEW_STALE', status: 409 });
    expect((await env.sales.list(env.scope, { kind: 'venda' })).total).toBe(0);
    expect(env.receivables.creates()).toBe(0);
  });

  it('mesma chave com outra natureza → 409 SERVICE_ORDER_IDEMPOTENCY_CONFLICT; mesma chave e mesmo corpo → a mesma venda (replayed)', async () => {
    await env.installDefaultRules();
    const order = await concludedOrder();
    const preview = await env.billing.preview(env.ctx('financeiro-1'), order.id, undefined, { fiscalOperationRuleId: MERCADORIA() });
    const input = { previewHash: preview.previewHash, idempotencyKey: key('faturar'), fiscalOperationRuleId: MERCADORIA() };
    const first = await env.billing.bill(env.ctx('financeiro-1'), order.id, input);
    expect(await env.billing.bill(env.ctx('financeiro-1'), order.id, input)).toMatchObject({ replayed: true, sale: { id: first.sale.id } });
    expect(await errorOf(env.billing.bill(env.ctx('financeiro-1'), order.id, { ...input, fiscalOperationRuleId: PRODUCAO() })))
      .toMatchObject({ code: 'SERVICE_ORDER_IDEMPOTENCY_CONFLICT', status: 409 });
    expect((await env.sales.list(env.scope, { kind: 'venda' })).total).toBe(1);
  });

  it('uma única regra de NF-e: vem pré-escolhida, a escolha é opcional e a venda nasce com ela', async () => {
    const rule = await env.fiscalProfiles.saveOperationRule({ scope: env.scope, actorId: 'dono-1', audit: async () => undefined }, {
      name: 'Venda SINTETICO', documentType: 'nfe', purpose: 'normal', cfopInternal: '5.102', cfopInterstate: '6102', cfopExport: null,
      icms: { csosn: '102' }, ibsCbs: { cstIbsCbs: '000', cclasstrib: '000001' }, validFrom: '2026-01-01',
    }, key('regra'));
    const order = await concludedOrder();
    const preview = await env.billing.preview(env.ctx('financeiro-1'), order.id);
    expect(preview.productFiscalOperation).toEqual({ required: false, options: [{ id: rule.id, name: 'Venda SINTETICO' }], chosen: { id: rule.id, name: 'Venda SINTETICO' } });
    const result = await env.billing.bill(env.ctx('financeiro-1'), order.id, { previewHash: preview.previewHash, idempotencyKey: key('faturar') });
    expect(await fiscalOf(result.sale.id)).toEqual({ nature: 'Venda SINTETICO', ruleId: null });
  });

  it('sem regra de NF-e vigente: fatura como antes (a nota aponta a lacuna depois); OS só de serviço não pede natureza e recusa a escolha', async () => {
    const order = await concludedOrder();
    const preview = await env.billing.preview(env.ctx('financeiro-1'), order.id);
    expect(preview.productFiscalOperation).toEqual({ required: false, options: [], chosen: null });
    const result = await env.billing.bill(env.ctx('financeiro-1'), order.id, { previewHash: preview.previewHash, idempotencyKey: key('faturar') });
    expect(await fiscalOf(result.sale.id)).toEqual({ nature: null, ruleId: null });

    await env.installDefaultRules();
    const serviceOrder = await concludedOrder(servicesOnly());
    const servicePreview = await env.billing.preview(env.ctx('financeiro-1'), serviceOrder.id);
    expect(servicePreview.productFiscalOperation).toBeNull();
    expect(await errorOf(env.billing.preview(env.ctx('financeiro-1'), serviceOrder.id, undefined, { fiscalOperationRuleId: MERCADORIA() })))
      .toMatchObject({ code: 'SERVICE_ORDER_BILLING_FISCAL_RULE_INVALID', status: 422 });
    const billed = await env.billing.bill(env.ctx('financeiro-1'), serviceOrder.id, { previewHash: servicePreview.previewHash, idempotencyKey: key('faturar') });
    expect(await fiscalOf(billed.sale.id)).toEqual({ nature: null, ruleId: null });
  });
});

/* ------------------------------------------------------------------------------------------------
 * Rotas
 * ---------------------------------------------------------------------------------------------- */

const ROUTE_SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const MEMBERS = {
  'dono-1': { role: 'company_owner', preset: 'dono' },
  'financeiro-1': { role: 'financial', preset: 'financeiro' },
  'tecnico-1': { role: 'operator', preset: 'tecnico' },
} as const satisfies Record<string, { role: string; preset: PresetProfileKey }>;
type Member = keyof typeof MEMBERS;
const MEMBER_IDS = Object.keys(MEMBERS) as Member[];

function preset(member: Member): EffectiveAccess {
  const profile = PRESET_PROFILES[MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildRouteFixture() {
  await setupCompany(ROUTE_SCOPE);
  for (const member of MEMBER_IDS) {
    env.backend.repository.addMember(ROUTE_SCOPE, member);
    env.appointmentsRepository.addMember(ROUTE_SCOPE, member);
  }
  await env.installDefaultRules();
  const audit: AuditSink = { record: async () => undefined };
  const context = await buildTestApp({}, {
    serviceOrdersBilling: { backend: env.backend, port: env.port, clock: env.clock, audit, operationRules: env.operationRules },
    usersFallbackData: {
      users: MEMBER_IDS.map((id) => ({ id, email: `${id}@exemplo.test`, status: 'active' as const, profile: { displayName: id }, createdAt: '2026-12-13T00:00:00.000Z', updatedAt: '2026-12-13T00:00:00.000Z' })),
    },
    membershipFallbackData: {
      tenantMemberships: MEMBER_IDS.map((id) => ({ actorId: id, tenantId: ACCESS_TEST_TENANT, role: 'operator', status: 'active' as const })),
      companyMemberships: MEMBER_IDS.map((id) => ({ actorId: id, tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, role: MEMBERS[id].role, status: 'active' as const })),
    },
  });
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    const id = request.actor?.id ?? '';
    if (!(id in MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    return preset(id as Member);
  });
  fixtures.push({ close: () => context.close() });
  const send = async (actor: Member, method: 'GET' | 'POST', url: string, payload?: unknown) => context.app.inject({
    method, url, headers: { authorization: `Bearer ${await accessTestToken(actor)}` },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
  return { send };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;

describe('F5-J2-FIX: rotas do faturamento da OS com a natureza da operação da peça', () => {
  it('prévia com ?fiscalOperationRuleId= mostra a escolha; o POST com a escolha fatura (201) e a venda nasce com a natureza', async () => {
    const fixture = await buildRouteFixture();
    const order = await concludedOrder();
    const plain = await fixture.send('financeiro-1', 'GET', `/api/service-orders/${order.id}/billing/preview`);
    expect(plain.statusCode).toBe(200);
    expect(data(plain).productFiscalOperation).toMatchObject({ required: true, chosen: null });
    expect(data(plain).productFiscalOperation.options).toHaveLength(2);
    const chosen = await fixture.send('financeiro-1', 'GET', `/api/service-orders/${order.id}/billing/preview?fiscalOperationRuleId=${PRODUCAO()}`);
    expect(chosen.statusCode).toBe(200);
    expect(data(chosen).productFiscalOperation.chosen).toEqual({ id: PRODUCAO(), name: 'Venda de produção própria' });
    const missingChoice = await fixture.send('financeiro-1', 'POST', `/api/service-orders/${order.id}/billing`, { previewHash: data(plain).previewHash, idempotencyKey: 'chave-j2os-http-0001' });
    expect([missingChoice.statusCode, errorCode(missingChoice.body)]).toEqual([422, 'SERVICE_ORDER_BILLING_FISCAL_RULE_REQUIRED']);
    const created = await fixture.send('financeiro-1', 'POST', `/api/service-orders/${order.id}/billing`, {
      previewHash: data(chosen).previewHash, idempotencyKey: 'chave-j2os-http-0002', fiscalOperationRuleId: PRODUCAO(),
    });
    expect(created.statusCode).toBe(201);
    expect(await fiscalOf(data(created).sale.id)).toEqual({ nature: 'Venda de produção própria', ruleId: null });
  });

  it('id fora do formato → 400; regra de outra empresa → 422 sem revelar; técnico continua 403 antes do corpo', async () => {
    const fixture = await buildRouteFixture();
    const order = await concludedOrder();
    const malformed = await fixture.send('financeiro-1', 'GET', `/api/service-orders/${order.id}/billing/preview?fiscalOperationRuleId=nao-e-uuid`);
    expect([malformed.statusCode, errorCode(malformed.body)]).toEqual([400, 'VALIDATION_ERROR']);
    const foreign = defaultOperationRuleId(otherScope, 'venda_mercadoria');
    const refused = await fixture.send('financeiro-1', 'GET', `/api/service-orders/${order.id}/billing/preview?fiscalOperationRuleId=${foreign}`);
    expect([refused.statusCode, errorCode(refused.body)]).toEqual([422, 'SERVICE_ORDER_BILLING_FISCAL_RULE_INVALID']);
    expect(refused.body).not.toContain(foreign);
    const badBody = await fixture.send('financeiro-1', 'POST', `/api/service-orders/${order.id}/billing`, { previewHash: 'a'.repeat(64), idempotencyKey: 'chave-j2os-http-0003', fiscalOperationRuleId: 'x' });
    expect([badBody.statusCode, errorCode(badBody.body)]).toEqual([400, 'VALIDATION_ERROR']);
    const technician = await fixture.send('tecnico-1', 'POST', `/api/service-orders/${order.id}/billing`, { fiscalOperationRuleId: 'x' });
    expect(technician.statusCode).toBe(403);
    expect(errorCode(technician.body)).toMatch(/^ACCESS_/u);
  });
});
