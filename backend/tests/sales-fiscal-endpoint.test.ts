import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { salesFiscalRouteAccess } from '../api/src/access-control/route-inventory/f4-venda-nota.js';
import { contractCycleOriginId } from '../api/src/fiscal/origins/index.js';
import {
  ACCESS_TEST_COMPANY,
  ACCESS_TEST_MEMBERS,
  ACCESS_TEST_TENANT,
  EMPTY_ACCESS,
  accessTestMemberData,
  sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { NFE_RULE, salesFiscalHarness } from './helpers/sales-fiscal-harness.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { FiscalCalculationSink } from '../api/src/fiscal/issuance/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F4-H1: rotas de emitir nota a partir da venda, do ciclo do contrato e da venda do PDV.
 * Desde a junção O7 o app.ts registra o plugin; o teste passa as peças pela opção salesFiscal do app de teste.
 * Pipeline: sessão (401) → empresa → RBAC → perfil `fiscal` (403 ANTES do corpo) → zod estrito (400) → serviço (prévia da
 * C5 + emissão da D4 com provedor falso) → resposta. "Só os seus": o vendedor com `fiscal: criar` só dos seus emite só a
 * venda dele. Tudo em memória; dados SINTETICOS.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

/** Vendedor com "emitir só as suas" (perfil personalizado: fiscal ver/criar só dos seus). */
function sellerWhoIssues(): EffectiveAccess {
  const base = preset('vendedor-1');
  return { ...base, profileId: 'custom:vendedor-emite', grants: [...base.grants.filter((grant) => grant.resource !== 'fiscal'),
    { resource: 'fiscal', actions: ['view', 'create'], ownOnly: true }] };
}

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture(options: { access?: (member: AccessTestMember) => EffectiveAccess; reached?: () => void } = {}) {
  const h = await salesFiscalHarness(SCOPE);
  const events: AuditEvent[] = [];
  const audit: AuditSink = {
    record: async (_request, event) => { events.push(event); },
    recordInTransaction: async (_request, event) => { events.push(event); },
  };
  const preview = options.reached
    ? { preview: async (...args: Parameters<typeof h.preview.preview>) => { options.reached!(); return h.preview.preview(...args); } }
    : h.preview;
  const context = await buildTestApp({}, {
    ...accessTestMemberData(),
    salesFiscal: {
      backend: h.fiscal, origins: h.origins, composer: h.issuanceComposer, providers: h.providers,
      preview, calculations: h.calculationSink as FiscalCalculationSink, quota: h.quota, clock: { now: () => new Date('2026-12-20T12:00:00.000Z') },
      drafts: h.drafts, links: h.links, audit,
    },
  } as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => (options.access ?? preset)((request.actor?.id ?? '') as AccessTestMember));
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember | null, method: HttpMethod, url: string, payload?: unknown) => (actor === null
    ? context.app.inject({ method, url, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) })
    : sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) }));
  return { h, send, events };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;
const error = (response: { body: string }) => JSON.parse(response.body).error;

describe('F4-H1: rotas de nota a partir da venda, do contrato e do PDV', () => {
  it('prévia → emissão com o previewHash → a venda mostra a nota viva (201, 200 na repetição)', async () => {
    const { h, send, events } = await buildFixture();
    const sale = await h.sale([{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100000 }, { itemId: h.cadeira.id, quantity: '2', unitPriceCents: 25000 }],
      { ruleId: NFE_RULE });
    const base = `/api/sales/${sale.id}/fiscal-documents`;
    const preview = await send('financeiro-1', 'POST', `${base}/preview`, { type: 'nfe' });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(data(preview).preview).toMatchObject({ type: 'nfe', preview: { totals: { icms: { amountCents: 27000 } } } });
    expect(JSON.stringify(data(preview))).not.toContain('"input"');
    const body = { type: 'nfe', previewHash: data(preview).preview.previewHash, idempotencyKey: 'chave-rota-h1-SINTETICO-0001' };
    const issued = await send('financeiro-1', 'POST', base, body);
    expect(issued.statusCode, issued.body).toBe(201);
    expect(data(issued).document).toMatchObject({ type: 'nfe', status: 'autorizada', origin: { kind: 'venda', id: sale.id } });
    expect((await send('financeiro-1', 'POST', base, body)).statusCode).toBe(200);
    const listed = await send('financeiro-1', 'GET', base);
    expect(listed.statusCode).toBe(200);
    expect(data(listed).live).toEqual([expect.objectContaining({ id: data(issued).document.id, status: 'autorizada' })]);
    expect(events.map((event) => event.action)).toEqual(['fiscal.issue.reserve', 'fiscal.issue.result']);
  });

  it('venda alterada depois da prévia → 409 FISCAL_PREVIEW_STALE; orçamento → 409 SALE_NOT_CONFIRMED; lacuna → 422 com a lista', async () => {
    const { h, send } = await buildFixture();
    const sale = await h.sale([{ itemId: h.semNcm.id, quantity: '1', unitPriceCents: 5000 }], { ruleId: NFE_RULE });
    const gaps = await send('financeiro-1', 'POST', `/api/sales/${sale.id}/fiscal-documents/preview`, { type: 'nfe' });
    expect(gaps.statusCode, gaps.body).toBe(422);
    expect(error(gaps)).toMatchObject({ code: 'FISCAL_ORIGIN_INCOMPLETE', details: { gaps: [expect.objectContaining({ code: 'PRODUCT_FISCAL_DATA_MISSING' })] } });
    const good = await h.sale([{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100000 }], { ruleId: NFE_RULE });
    const stale = await send('financeiro-1', 'POST', `/api/sales/${good.id}/fiscal-documents`,
      { type: 'nfe', previewHash: 'f'.repeat(64), idempotencyKey: 'chave-rota-h1-SINTETICO-0002' });
    expect(stale.statusCode).toBe(409);
    expect(error(stale).code).toBe('FISCAL_PREVIEW_STALE');
    const quote = await h.sales.create(h.salesContext(), { kind: 'orcamento', idempotencyKey: 'orcamento-rota-h1', partyId: h.cliente.id,
      items: [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100000 }] });
    const notConfirmed = await send('financeiro-1', 'POST', `/api/sales/${quote.id}/fiscal-documents/preview`, { type: 'nfe' });
    expect(notConfirmed.statusCode).toBe(409);
    expect(error(notConfirmed).code).toBe('SALE_NOT_CONFIRMED');
  });

  it('vendedor emite só se tiver fiscal.create e a venda for dele', async () => {
    // Perfil pronto do vendedor: só vê as notas (sem emitir) → 403 antes do corpo, nada calculado.
    let reached = 0;
    const plain = await buildFixture({ reached: () => { reached += 1; } });
    const own = await plain.h.sales.create(plain.h.salesContext('vendedor-1'), { kind: 'venda', idempotencyKey: 'venda-do-vendedor-h1', partyId: plain.h.cliente.id,
      items: [{ itemId: plain.h.mesa.id, quantity: '1', unitPriceCents: 100000 }], fiscalOperationRuleId: NFE_RULE });
    const denied = await plain.send('vendedor-1', 'POST', `/api/sales/${own.id}/fiscal-documents/preview`, { campo: 'desconhecido' });
    expect(denied.statusCode).toBe(403);
    expect(error(denied).code).toBe('ACCESS_ACTION_DENIED');
    expect(reached).toBe(0);

    // Perfil com "emitir só as suas": a venda dele sim; a do dono responde como a que não existe.
    const custom = await buildFixture({ access: (member) => (member === 'vendedor-1' ? sellerWhoIssues() : preset(member)) });
    const mine = await custom.h.sales.create(custom.h.salesContext('vendedor-1'), { kind: 'venda', idempotencyKey: 'venda-do-vendedor-h1', partyId: custom.h.cliente.id,
      items: [{ itemId: custom.h.mesa.id, quantity: '1', unitPriceCents: 100000 }], fiscalOperationRuleId: NFE_RULE });
    const other = await custom.h.sale([{ itemId: custom.h.mesa.id, quantity: '1', unitPriceCents: 100000 }], { ruleId: NFE_RULE });
    expect(mine.ownerId).toBe('vendedor-1');
    const ok = await custom.send('vendedor-1', 'POST', `/api/sales/${mine.id}/fiscal-documents/preview`, { type: 'nfe' });
    expect(ok.statusCode, ok.body).toBe(200);
    const issued = await custom.send('vendedor-1', 'POST', `/api/sales/${mine.id}/fiscal-documents`,
      { type: 'nfe', previewHash: data(ok).preview.previewHash, idempotencyKey: 'chave-rota-h1-SINTETICO-0003' });
    expect(issued.statusCode, issued.body).toBe(201);
    const notMine = await custom.send('vendedor-1', 'POST', `/api/sales/${other.id}/fiscal-documents/preview`, { type: 'nfe' });
    const unknown = await custom.send('vendedor-1', 'POST', '/api/sales/0f0e0d0c-0b0a-4908-8706-050403020100/fiscal-documents/preview', { type: 'nfe' });
    expect([notMine.statusCode, error(notMine).code, error(notMine).message]).toEqual([404, error(unknown).code, error(unknown).message]);
    expect(unknown.statusCode).toBe(404);
    expect(data(await custom.send('vendedor-1', 'GET', `/api/sales/${other.id}/fiscal-documents`)).documents).toEqual([]);
  });

  it('ciclo do contrato (NFS-e) e venda do PDV (NFC-e) pelas rotas próprias', async () => {
    const { h, send } = await buildFixture();
    const { contract, billing } = await h.contractCycle('2026-11');
    const cycle = `/api/recurring-contracts/${contract.id}/cycles/${billing.id}/fiscal-documents`;
    const cyclePreview = await send('financeiro-1', 'POST', `${cycle}/preview`, { type: 'nfse' });
    expect(cyclePreview.statusCode, cyclePreview.body).toBe(200);
    expect(data(cyclePreview).preview).toMatchObject({ factDate: '2026-11-01', origin: { id: contractCycleOriginId(contract.id, billing.id) } });
    const cycleIssued = await send('financeiro-1', 'POST', cycle, { type: 'nfse', previewHash: data(cyclePreview).preview.previewHash,
      idempotencyKey: 'chave-rota-h1-SINTETICO-0004' });
    expect(cycleIssued.statusCode, cycleIssued.body).toBe(201);
    expect(data(await send('financeiro-1', 'GET', cycle)).live).toHaveLength(1);

    const posSaleId = '0c5a0000-0000-4000-8000-0000000000c9';
    await h.posSale(posSaleId, [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100000 }]);
    const pos = `/api/pos/sales/${posSaleId}/fiscal-documents`;
    const posPreview = await send('financeiro-1', 'POST', `${pos}/preview`, { type: 'nfce' });
    expect(posPreview.statusCode, posPreview.body).toBe(200);
    expect(data(posPreview).preview.recipient).toEqual({ partyId: null, name: null, identified: false });
    const posIssued = await send('financeiro-1', 'POST', pos, { type: 'nfce', previewHash: data(posPreview).preview.previewHash,
      idempotencyKey: 'chave-rota-h1-SINTETICO-0005' });
    expect(posIssued.statusCode, posIssued.body).toBe(201);
    expect(data(posIssued).document).toMatchObject({ type: 'nfce', recipientPartyId: null });
  });

  it('401 sem sessão; 403 sem perfil antes do corpo; 400 com campo desconhecido ou modelo fora da lista', async () => {
    const { h, send } = await buildFixture({ access: (member) => (member === 'leitura-1' ? EMPTY_ACCESS : preset(member)) });
    const sale = await h.sale([{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100000 }], { ruleId: NFE_RULE });
    const url = `/api/sales/${sale.id}/fiscal-documents/preview`;
    expect((await send(null, 'POST', url, { type: 'nfe' })).statusCode).toBe(401);
    const empty = await send('leitura-1', 'POST', url, { type: 'nfe' });
    expect(empty.statusCode).toBe(403);
    expect((await send('financeiro-1', 'POST', url, { type: 'nfe', extra: true })).statusCode).toBe(400);
    expect((await send('financeiro-1', 'POST', url, { type: 'cte' })).statusCode).toBe(400);
    expect((await send('financeiro-1', 'POST', '/api/sales/nao-e-uuid/fiscal-documents/preview', { type: 'nfe' })).statusCode).toBe(400);
  });

  it('o fragmento f4-venda-nota cobre as 9 rotas registradas, com a ação certa', async () => {
    const { send } = await buildFixture();
    expect(Object.keys(salesFiscalRouteAccess.routes)).toHaveLength(9);
    for (const [route, decision] of Object.entries(salesFiscalRouteAccess.routes)) {
      const action = route.startsWith('GET ') ? 'view' : 'create';
      expect(JSON.stringify(decision)).toContain(`"${action}"`);
    }
    expect((await send('contador-1', 'GET', '/api/pos/sales/0c5a0000-0000-4000-8000-0000000000c9/fiscal-documents')).statusCode).toBe(200);
  });
});
