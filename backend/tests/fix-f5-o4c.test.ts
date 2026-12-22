import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import Fastify from 'fastify';
import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { receivedInvoiceImportRouteSchema } from '../api/src/plugins/public-fiscal-focus.js';
import { PosRepository } from '../api/src/pos/pos.repository.js';
import { SaleV2Service } from '../api/src/pos/sales-v2/index.js';
import { ShiftService, inMemoryShiftBackend } from '../api/src/pos/shifts/index.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { POS_QUOTE_PRODUCT_ID, posQuotesDomain } from './helpers/pos-quotes-domain.js';
import { PRODUTO, fakeSaleV2Backend, shiftId, terminalId } from './helpers/pos-sale-v2-fake.js';

import type { FastifyInstance } from 'fastify';
import type { DatabaseService } from '../api/src/database/index.js';
import type { SaleV2ActorContext, StoredSaleV2 } from '../api/src/pos/sales-v2/index.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { WorkspaceRecordData } from '../api/src/workspace-records/index.js';

/*
 * FIX-F5-O4c (achados da auditoria do FIX-F5-O4b), sem banco. Dados SINTETICOS.
 *   M1 — devolução, comissão e conversão de orçamento do PDV avançado procuravam UMA venda pela leitura completa da rota antiga
 *        (`listSales`, até 100 mil vendas com itens e pagamentos; acima do teto, 422 POS_SALE_LIST_TOO_LARGE). Agora buscam pelo
 *        id (`PosRepository.findSale`), com o MESMO alcance da lista antiga (empresa + unidades da pessoa; a lista antiga não
 *        aplicava "só os seus" e a busca também não aplica). A prova no Postgres (outra empresa, outra unidade, membro sem unidade)
 *        está em f5-pdv-venda.integration.test.ts.
 *   B2 — a venda v2 no modo da rota antiga não tem mais folga de 1 centavo nos pagamentos: o ajuste (`fitLegacyPayments`) já
 *        deixa a soma exata; quem chegar ao núcleo sem passar por ele com ±1 centavo é recusado.
 */

const tenant = 'tenant_1';
const company = 'company-1';
const UNIT = '22222222-2222-4222-8222-222222222222';

async function token(actorId: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: Partial<JwtClaimsPayload> = { tenantId: tenant, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ companyId: company, tenantId: tenant }] };
  return new SignJWT(payload).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
    .setSubject(actorId).setIssuedAt(now).setExpirationTime(now + 3_600).sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}

function storedSale(id: string, extra: Partial<StoredSaleV2> = {}): StoredSaleV2 {
  const at = new Date(Date.UTC(2026, 11, 14, 10, 0, 0)).toISOString();
  return {
    id, terminalId, shiftId, businessUnitId: null, ownerId: 'caixa-1', clientId: null, vendor: 'Vendedora SINTETICO', observations: null, items: [],
    subtotalCents: 2500, discountCents: 0, totalCents: 2500, changeCents: 0, payments: [], status: 'concluida', createdAt: at, createdBy: 'caixa-1',
    cancelReason: null, canceledAt: null, canceledBy: null, ...extra,
  };
}

type Stored = WorkspaceRecordData & { id: string; resource: string };

/** App de teste com o PDV real (`PosRepository`) sobre a venda v2 em memória, com o teto da leitura completa em 1. */
async function appWithLimitedPos() {
  const domain = await posQuotesDomain({ tenantId: tenant, companyId: company });
  const context = await buildTestApp({}, {
    billing: cobrancaComPlano('business', tenant, company),
    moduleAccess: new InMemoryWorkspaceModuleAccessService(new Set(['pos', 'inventory'])),
    sales: domain.salesOption,
    usersFallbackData: {
      users: [{ id: 'admin-1', email: 'admin-1@exemplo.test', status: 'active' as const, profile: { displayName: 'admin-1' }, createdAt: '2026-07-02T00:00:00.000Z', updatedAt: '2026-07-02T00:00:00.000Z' }],
    },
    membershipFallbackData: {
      tenantMemberships: [{ actorId: 'admin-1', tenantId: tenant, role: 'operator', status: 'active' as const }],
      companyMemberships: [{ actorId: 'admin-1', tenantId: tenant, companyId: company, role: 'manager', status: 'active' as const }],
    },
  });
  const env = fakeSaleV2Backend();
  // O dublê não filtra unidade; aqui a leitura da venda aplica a MESMA regra do Postgres (`unitFilter`: sem unidade sempre; com
  // unidade só as da sessão, lista vazia = nenhuma). A regra de verdade está provada no banco (f5-pdv-venda.integration).
  const byId = env.backend.repository.sale;
  env.backend.repository.sale = async (tx, target, id, lock) => {
    const found = await byId(tx, target, id, lock);
    return found && (found.businessUnitId === null || (target.businessUnitIds ?? []).includes(found.businessUnitId)) ? found : null;
  };
  const sales = { company: randomUUID(), other: randomUUID(), unit: randomUUID(), canceled: randomUUID() };
  env.sales.set(sales.company, storedSale(sales.company));
  env.sales.set(sales.other, storedSale(sales.other));
  env.sales.set(sales.unit, storedSale(sales.unit, { businessUnitId: UNIT }));
  env.sales.set(sales.canceled, storedSale(sales.canceled, { status: 'cancelada', cancelReason: 'Erro de digitação SINTETICO', canceledAt: new Date().toISOString(), canceledBy: 'Caixa' }));
  const limited = new PosRepository({} as DatabaseService, undefined, new ShiftService(inMemoryShiftBackend()), new SaleV2Service(env.backend, { listAllMax: 1 }));
  // Todo método do PDV do app passa a ser o do repositório limitado (o que existir no protótipo).
  const target = context.app.pos as unknown as Record<string, (...args: unknown[]) => unknown>;
  const source = limited as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of Object.getOwnPropertyNames(PosRepository.prototype)) {
    if (name === 'constructor' || typeof source[name] !== 'function') continue;
    vi.spyOn(target, name).mockImplementation((...args: unknown[]) => source[name]!(...args));
  }
  // Sem banco no app de teste: registros (devolução e registro do caixa) em memória.
  const store = new Map<string, Stored>();
  const records = context.app.workspaceRecords;
  vi.spyOn(records, 'create').mockImplementation(async (input) => {
    const record: Stored = { ...input.data, id: randomUUID(), resource: input.resource };
    store.set(record.id, record);
    return { ...record };
  });
  vi.spyOn(records, 'listAll').mockImplementation(async (input) => [...store.values()].filter((item) => item.resource === input.resource));
  vi.spyOn(records, 'list').mockImplementation(async (input) => {
    const items = [...store.values()].filter((item) => item.resource === input.resource);
    return { items, total: items.length, page: 1, pageSize: items.length || 50 };
  });
  // A comissão vai para Vendas pela ponte (`posSales`): aqui só registra a venda que chegou.
  const recorded: string[] = [];
  vi.spyOn(context.app.posSales, 'recordSale').mockImplementation(async (input) => {
    recorded.push(input.sale.id);
    return { created: true, salesDocumentId: randomUUID(), salespersonId: randomUUID(), warning: null };
  });
  return Object.assign(context, { env, sales, store, recorded, domain, limited });
}

async function send(app: FastifyInstance, method: 'POST' | 'PATCH', url: string, payload: Record<string, unknown>) {
  return app.inject({ method, url, headers: { authorization: `Bearer ${await token('admin-1')}`, 'idempotency-key': `o4c-${randomUUID()}` }, payload });
}

const returnBody = (saleId: string, key: string) => ({ saleId, operator: 'Supervisora SINTETICO', refundMethod: 'pix', reason: 'defeito', idempotencyKey: key });

describe('FIX-F5-O4c M1: devolução, comissão e conversão buscam a venda pelo id (sem a leitura completa)', () => {
  const contexts: Array<{ close: () => Promise<void> }> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (contexts.length) await contexts.pop()!.close();
  });

  it('com o teto da leitura completa em 1 e várias vendas: a lista antiga recusa (422), e devolução, comissão e conversão acham a venda', async () => {
    const context = await appWithLimitedPos();
    contexts.push(context);
    await expect(context.limited.listSales({ tenantId: tenant, companyId: company, businessUnitIds: [] })).rejects.toMatchObject({ code: 'POS_SALE_LIST_TOO_LARGE', statusCode: 422 });

    const returned = await send(context.app, 'POST', '/api/pos/advanced/returns', returnBody(context.sales.company, 'devolucao-o4c-0001'));
    expect(returned.statusCode, returned.body).toBe(200);
    expect(returned.json().data).toMatchObject({ saleId: context.sales.company, refundAmount: 25, items: [] });

    const commission = await send(context.app, 'POST', '/api/pos/advanced/commissions', { saleId: context.sales.other, idempotencyKey: 'comissao-o4c-0001' });
    expect(commission.statusCode, commission.body).toBe(200);
    expect(commission.json().data).toMatchObject({ saleId: context.sales.other, created: true });
    expect(context.recorded).toEqual([context.sales.other]);

    const quote = await send(context.app, 'POST', '/api/pos/advanced/quotes', {
      validUntil: '2026-12-31', items: [{ productId: POS_QUOTE_PRODUCT_ID, name: 'Produto', quantity: 1, unitPrice: 10 }], total: 10, idempotencyKey: 'orcamento-o4c-0001',
    });
    expect(quote.statusCode, quote.body).toBe(200);
    const converted = await send(context.app, 'PATCH', `/api/pos/advanced/quotes/${quote.json().data.id as string}`, { status: 'convertido', convertedSaleId: context.sales.company });
    expect(converted.statusCode, converted.body).toBe(200);
    expect(converted.json().data).toMatchObject({ status: 'convertido', convertedSaleId: context.sales.company });
    // Nenhuma das três leu a lista inteira.
    expect(context.env.log.filter((entry) => entry.startsWith('list:'))).toEqual(['list:todos']);
  });

  it('venda de unidade fora do alcance (membro sem unidade), cancelada, inexistente ou id fora do formato → o MESMO "não encontrada" de sempre', async () => {
    const context = await appWithLimitedPos();
    contexts.push(context);
    const missing = [context.sales.unit, context.sales.canceled, randomUUID()];
    const outcomes: Array<[string, number, string]> = [];
    for (const [index, saleId] of missing.entries()) {
      const returned = await send(context.app, 'POST', '/api/pos/advanced/returns', returnBody(saleId, `devolucao-o4c-falta-${index}`));
      outcomes.push(['devolucao', returned.statusCode, returned.json().error?.code as string]);
      const commission = await send(context.app, 'POST', '/api/pos/advanced/commissions', { saleId, idempotencyKey: `comissao-o4c-falta-${index}` });
      outcomes.push(['comissao', commission.statusCode, commission.json().error?.code as string]);
    }
    expect(outcomes).toEqual(missing.flatMap(() => [['devolucao', 404, 'POS_RETURN_SALE_NOT_FOUND'], ['comissao', 404, 'POS_COMMISSION_SALE_NOT_FOUND']]));
    expect(context.recorded).toEqual([]);
    expect([...context.store.values()].filter((item) => item.resource === 'pos-returns')).toEqual([]);

    const quote = await send(context.app, 'POST', '/api/pos/advanced/quotes', {
      validUntil: '2026-12-31', items: [{ productId: POS_QUOTE_PRODUCT_ID, name: 'Produto', quantity: 1, unitPrice: 10 }], total: 10, idempotencyKey: 'orcamento-o4c-0002',
    });
    const quoteId = quote.json().data.id as string;
    for (const saleId of [...missing, 'nao-e-uuid']) {
      const converted = await send(context.app, 'PATCH', `/api/pos/advanced/quotes/${quoteId}`, { status: 'convertido', convertedSaleId: saleId });
      expect(converted.statusCode, `${saleId}: ${converted.body}`).toBe(422);
      expect(converted.json().error.code, saleId).toBe('POS_QUOTE_SALE_NOT_FOUND');
    }
    expect((await context.domain.store.repository.get({ tenantId: tenant, companyId: company }, quoteId))?.status).toBe('enviado');
  });

  // Triagem F5-FIXO4C (M1): a busca por id normaliza a caixa; o id do corpo tem de ser normalizado também, senão a mesma
  // venda escrita em MAIÚSCULAS escapa da conferência de duplicidade (texto) e do índice único (`data->>'saleId'`).
  it('o mesmo id em MAIÚSCULAS não registra segunda devolução nem segunda comissão da mesma venda', async () => {
    const context = await appWithLimitedPos();
    contexts.push(context);
    const first = await send(context.app, 'POST', '/api/pos/advanced/returns', returnBody(context.sales.company, 'devolucao-o4c-caixa-1'));
    expect(first.statusCode, first.body).toBe(200);
    const upper = await send(context.app, 'POST', '/api/pos/advanced/returns', returnBody(context.sales.company.toUpperCase(), 'devolucao-o4c-caixa-2'));
    expect(upper.statusCode, upper.body).toBe(409);
    expect(upper.json().error.code).toBe('POS_RETURN_ALREADY_RECORDED');
    const returns = [...context.store.values()].filter((item) => item.resource === 'pos-returns');
    expect(returns).toHaveLength(1);
    expect((returns[0] as { saleId?: string }).saleId).toBe(context.sales.company);

    const commission = await send(context.app, 'POST', '/api/pos/advanced/commissions', { saleId: context.sales.other.toUpperCase(), idempotencyKey: 'comissao-o4c-caixa-1' });
    expect(commission.statusCode, commission.body).toBe(200);
    expect(commission.json().data).toMatchObject({ saleId: context.sales.other });
    expect(context.recorded).toEqual([context.sales.other]);
  });
});

// F5-L1 (R-F5-01): a importação não dá mais entrada no estoque; `costUnknownItems` (custo desconhecido da entrada) saiu do
// contrato e entrou `stockEntry` (entered: false + o caminho da entrada por XML). As mesmas garantias do contrato continuam:
// documentado no OpenAPI gerado e no artefato guardado, e o esquema não corta campos a mais.
describe('FIX-F5-O4c B3 → F5-L1: `stockEntry` no contrato da importação de produtos da NF-e recebida', () => {
  type Schema = { type?: string; minimum?: number; description?: string; enum?: unknown[]; properties?: Record<string, Schema>; items?: Schema };
  const dataOf = (operation: { responses?: Record<string, { content?: Record<string, { schema?: Schema }> }> } | undefined) =>
    operation?.responses?.['200']?.content?.['application/json']?.schema?.properties?.data;

  it('o OpenAPI da rota (gerado e o artefato guardado) descreve a resposta com `stockEntry` (entered: false, message, next)', async () => {
    const context = await buildTestApp();
    try {
      await context.app.ready();
      const document = context.app.swagger() as { paths: Record<string, { post?: Parameters<typeof dataOf>[0] }> };
      const data = dataOf(document.paths['/api/fiscal/imports/received-nfe']?.post);
      expect(data?.properties?.stockEntry).toMatchObject({ type: 'object', properties: { entered: { type: 'boolean', enum: [false] }, message: { type: 'string' }, next: { type: 'string' } } });
      expect(data?.properties?.stockEntry?.description).toContain('não muda o estoque');
      expect(Object.keys(data?.properties ?? {}).sort()).toEqual(['accessKey', 'businessUnitId', 'created', 'products', 'replayed', 'stockEntry', 'updated']);
    } finally {
      await context.close();
    }
    const stored = JSON.parse(readFileSync(new URL('../docs/openapi/dz23-api-1.0.openapi.json', import.meta.url), 'utf8')) as { paths: Record<string, { post?: Parameters<typeof dataOf>[0] }> };
    expect(dataOf(stored.paths['/api/fiscal/imports/received-nfe']?.post)?.properties?.stockEntry).toMatchObject({ type: 'object' });
    expect(dataOf(stored.paths['/api/fiscal/imports/received-nfe']?.post)?.properties).not.toHaveProperty('costUnknownItems');
  });

  it('o esquema documenta e não corta a resposta: campos a mais continuam e `stockEntry` sai inteiro', async () => {
    const app = Fastify();
    try {
      app.get('/teste', { schema: { response: receivedInvoiceImportRouteSchema.response } }, async () => ({
        success: true, requestId: 'req-1', timestamp: '2026-12-14T10:00:00.000Z', meta: { extra: 1 },
        data: { accessKey: '3'.repeat(44), created: 1, updated: 0, products: [{ id: 'p1', sku: 'SKU-SINTETICO', name: 'Produto SINTETICO', unit: 'UN' }], replayed: false, stockEntry: { entered: false, message: 'Para dar entrada no estoque, use Compras → Notas para dar entrada.', next: '/dashboard/compras?aba=notas' }, outro: 'x' },
      }));
      const body = (await app.inject({ method: 'GET', url: '/teste' })).json();
      expect(body).toEqual({
        success: true, requestId: 'req-1', timestamp: '2026-12-14T10:00:00.000Z', meta: { extra: 1 },
        data: { accessKey: '3'.repeat(44), created: 1, updated: 0, products: [{ id: 'p1', sku: 'SKU-SINTETICO', name: 'Produto SINTETICO', unit: 'UN' }], replayed: false, stockEntry: { entered: false, message: 'Para dar entrada no estoque, use Compras → Notas para dar entrada.', next: '/dashboard/compras?aba=notas' }, outro: 'x' },
      });
    } finally {
      await app.close();
    }
  });
});

describe('FIX-F5-O4c B2: a venda v2 no modo da rota antiga não tem folga nos pagamentos', () => {
  const ctx: SaleV2ActorContext = { scope: { tenantId: tenant, companyId: company, businessUnitIds: [] }, actorId: 'caixa-1', ownerOnly: false, foreignShift: 'forbidden', audit: null };
  const input = (amountCents: number) => ({
    deviceId: '', clientSaleId: '', terminalId, shiftId, items: [{ productId: PRODUTO, qtyMilli: 1000, unitPriceCents: 3333, discountCents: 0 }], discountCents: 0,
    payments: [{ method: 'pix' as const, amountCents }], changeCents: 0,
  });

  it('soma 1 centavo acima ou abaixo do total, sem passar pelo ajuste da rota antiga → 422 POS_PAYMENTS_MISMATCH e nada gravado; a soma exata passa', async () => {
    const fake = fakeSaleV2Backend();
    const service = new SaleV2Service(fake.backend);
    for (const amount of [3334, 3332]) {
      await expect(service.finalize(ctx, input(amount), { idempotencyKey: `chave-o4c-b2-legada-${amount}`, fingerprint: 'a'.repeat(64), legacy: true }))
        .rejects.toMatchObject({ code: 'POS_PAYMENTS_MISMATCH', statusCode: 422, details: { paidCents: amount, totalCents: 3333 } });
    }
    expect(fake.log.filter((entry) => entry === 'claim' || entry === 'insertSale' || entry.startsWith('finance:'))).toEqual([]);
    await expect(service.finalize(ctx, input(3333), { idempotencyKey: 'chave-o4c-b2-legada-exata', fingerprint: 'b'.repeat(64), legacy: true }))
      .resolves.toMatchObject({ totalCents: 3333, payments: [expect.objectContaining({ method: 'pix', amountCents: 3333 })] });
  });
});
