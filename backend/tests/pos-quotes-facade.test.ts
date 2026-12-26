import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';
import { catalogRepositoryPosCatalog } from '../api/src/pos/pos-catalog.port.js';
import { readPosQuoteMarker } from '../api/src/pos/pos-quote-marker.js';
import { PosQuotesFacade } from '../api/src/pos/pos-quotes.facade.js';
import { InMemoryPricingRepository } from '../api/src/pricing/index.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { SalesService, inMemorySalesStore } from '../api/src/sales/sales.service.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { seedPosQuote } from './helpers/pos-quotes-domain.js';
import { RecordingCommissionsPort, RecordingInventoryPort, RecordingReceivablesPort } from './helpers/sales-test-ports.js';

import type { FastifyInstance } from 'fastify';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { PosSale } from '../api/src/pos/index.js';
import type { PosQuoteInput } from '../api/src/pos/pos-quotes.facade.js';
import type { SalesContext } from '../api/src/sales/sales.service.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';

/*
 * F2-F2: os orçamentos do PDV (aba Avançado › Orçamentos e "Salvar como orçamento" no caixa) deixam
 * o JSON genérico (`workspace_records` `pos-quotes`) e passam a ser documentos de venda do domínio
 * (C4): tipo `orcamento`, origem `pdv`. A rota do PDV vira fachada: o contrato `Quote` do front
 * continua, mas criar, listar, converter (em venda PELO CAIXA) e cancelar/expirar gravam e leem
 * `sales_documents`, com as transições, a trilha e a idempotência do domínio.
 *
 * Rulings (ver o relatório):
 *   - nasce `enviado` (entregue ao cliente; o mesmo que a E3 fez com os antigos `aberto`);
 *   - "aberto" = rascunho/enviado/aprovado dentro da validade; "expirado" é calculado pela validade
 *     (e só se grava `expirado` quando a validade passou); "cancelado" = `recusado`;
 *   - "convertido" exige a venda CONCLUÍDA do caixa (`convertedSaleId`): nenhuma venda nova nem conta
 *     a receber nasce aqui (o caixa já lançou e a PosSalesBridge já espelhou); o vínculo fica nas
 *     observações internas (JSON `pdvQuote.convertedSaleId`) e converter de novo em Vendas é recusado;
 *   - "excluir" não apaga: o domínio não apaga documento de venda — vira `recusado` ("Excluído no
 *     PDV") e continua no histórico de Vendas; orçamento convertido não se exclui (409).
 */

const tenant = 'tenant_1';
const company = 'company-1';
const scope = { tenantId: tenant, companyId: company };
const TODAY = '2026-12-02';
const CORTE = '7dabba9b-10ab-4be7-9eaa-f2cfa88a7262';
const POMADA = '069854db-e43c-49ca-8c97-8ca3e202697d';

async function buildDomain() {
  const parties = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  const pricing = new InMemoryPricingRepository();
  const store = inMemorySalesStore();
  const receivables = new RecordingReceivablesPort(scope);
  const commissions = new RecordingCommissionsPort();
  await catalog.transaction((tx) => catalog.create(tx, scope, {
    type: 'servico', format: 'simples', name: 'Corte masculino', sku: 'CORTE', unit: 'UN', salePriceCents: 6000,
  }, 'user-dono', { id: CORTE }));
  await catalog.transaction((tx) => catalog.create(tx, scope, {
    type: 'produto', format: 'simples', name: 'Pomada modeladora', sku: 'POM', unit: 'UN', salePriceCents: 4000,
  }, 'user-dono', { id: POMADA }));
  const cliente = await parties.create(undefined, scope, { kind: 'pf', roles: ['customer'], name: 'Maria Cliente' }, 'user-dono');
  await pricing.transaction((tx) => pricing.createSalesperson(tx, scope, { name: 'Lucas', userId: 'vendedor-1', active: true }, 'user-dono'));
  const consumerIds: string[] = [];
  const facade = new PosQuotesFacade<unknown>({
    store,
    lookups: { parties, catalog, pricing },
    salespeople: { list: (target) => pricing.listSalespeople(target) },
    consumers: {
      ensure: async (target, id, actorId) => {
        consumerIds.push(id);
        if (await parties.get(target, id)) return;
        await parties.create(undefined, target, { id, kind: 'pf', roles: ['customer'], name: 'Consumidor final' }, actorId);
      },
    },
    catalog: catalogRepositoryPosCatalog(catalog),
    today: () => TODAY,
  });
  // O serviço de Vendas (o da tela de Vendas) sobre o MESMO armazenamento.
  const sales = new SalesService<unknown>({
    store, lookups: { parties, catalog, pricing }, receivables, commissions, inventory: new RecordingInventoryPort(), today: () => TODAY,
  });
  return { parties, catalog, pricing, store, receivables, commissions, facade, sales, cliente, consumerIds };
}

function context(actorId = 'vendedor-1', events: AuditEvent[] = []): SalesContext {
  return {
    scope,
    actorId,
    canApprove: true,
    audit: async (event) => { events.push(event); },
    authorize: () => undefined,
  };
}

function quoteInput(overrides: Partial<PosQuoteInput> = {}): PosQuoteInput {
  return {
    validUntil: '2026-12-09',
    items: [
      { productId: CORTE, name: 'Corte', quantity: 1, unitPrice: 60 },
      { productId: POMADA, name: 'Pomada', quantity: 2, unitPrice: 20, discount: 5 },
    ],
    discount: 5,
    total: 90,
    idempotencyKey: `orcamento-${randomUUID()}`,
    ...overrides,
  };
}

describe('F2-F2: fachada dos orçamentos do PDV sobre o domínio de vendas', () => {
  let d: Awaited<ReturnType<typeof buildDomain>>;
  beforeEach(async () => {
    d = await buildDomain();
  });

  it('criar grava um orçamento do domínio (origem pdv, enviado, com itens, desconto e dono) e devolve o contrato Quote', async () => {
    const events: AuditEvent[] = [];
    const { quote, created } = await d.facade.create(context('vendedor-1', events), quoteInput({ clientId: d.cliente.id, vendor: 'Lucas', notes: 'Cliente volta sexta' }));
    expect(created).toBe(true);
    const doc = await d.sales.get(scope, quote.id);
    expect(doc).toMatchObject({ kind: 'orcamento', origin: 'pdv', status: 'enviado', partyId: d.cliente.id, ownerId: 'vendedor-1', validUntil: '2026-12-09', issueDate: TODAY, notes: 'Cliente volta sexta' });
    expect(doc!.salespersonId).toBeDefined();
    expect(doc!.items.map((item) => [item.itemId, item.quantity, item.unitPriceCents, item.discountCents ?? 0])).toEqual([[CORTE, '1', 6000, 0], [POMADA, '2', 2000, 500]]);
    expect(doc!.totals).toMatchObject({ itemsCents: 9500, discountCents: 500, totalCents: 9000 });
    expect(quote).toMatchObject({
      number: '0001', status: 'aberto', clientId: d.cliente.id, clientName: 'Maria Cliente', vendor: 'Lucas', discount: 5, total: 90, validUntil: '2026-12-09',
      items: [
        { productId: CORTE, name: 'Corte', quantity: 1, unitPrice: 60 },
        { productId: POMADA, name: 'Pomada', quantity: 2, unitPrice: 20, discount: 5 },
      ],
    });
    // Trilha do domínio na criação e na entrega (rascunho → enviado).
    expect(events.map((event) => event.action)).toEqual(['sales.quote.create', 'sales.quote.status']);
    // Aparece na lista de Vendas como orçamento de origem PDV.
    const listed = await d.sales.list(scope, { kind: 'orcamento' });
    expect(listed.items.map((item) => [item.id, item.origin])).toEqual([[quote.id, 'pdv']]);
  });

  it('idempotente: a mesma chave devolve o mesmo orçamento (um documento só, sem segunda trilha)', async () => {
    const input = quoteInput();
    const first = await d.facade.create(context(), input);
    const events: AuditEvent[] = [];
    const second = await d.facade.create(context('vendedor-1', events), input);
    expect(second.created).toBe(false);
    expect(second.quote.id).toBe(first.quote.id);
    expect(events).toEqual([]);
    expect((await d.sales.list(scope, { kind: 'orcamento' })).total).toBe(1);
  });

  it('sem cliente (ou com cliente que não é cliente ativo): vai para o "Consumidor final" e guarda o nome digitado', async () => {
    const { quote } = await d.facade.create(context(), quoteInput({ clientName: 'João do balcão' }));
    const doc = await d.sales.get(scope, quote.id);
    expect(d.consumerIds).toEqual([doc!.partyId]);
    expect(quote.clientName).toBe('João do balcão');
    expect(quote.clientId).toBeUndefined();
  });

  it('item fora do catálogo: 422 POS_PRODUCT_NOT_FOUND e nada gravado', async () => {
    await expect(d.facade.create(context(), quoteInput({ items: [{ productId: randomUUID(), name: 'Sumiu', quantity: 1, unitPrice: 1 }] })))
      .rejects.toMatchObject({ code: 'POS_PRODUCT_NOT_FOUND', statusCode: 422 });
    expect((await d.sales.list(scope, {})).total).toBe(0);
  });

  it('lista: só orçamentos de origem pdv; enviado → aberto; validade vencida → expirado (calculado); recusado → cancelado', async () => {
    const aberto = (await d.facade.create(context(), quoteInput())).quote;
    const vencido = (await d.facade.create(context(), quoteInput({ validUntil: TODAY }))).quote;
    const cancelado = (await d.facade.create(context(), quoteInput())).quote;
    await d.facade.cancel(context(), cancelado.id);
    // Orçamento feito na tela de Vendas (origem manual) não aparece no PDV.
    await d.sales.create(context(), { kind: 'orcamento', partyId: d.cliente.id, items: [{ itemId: CORTE, quantity: '1' }], idempotencyKey: 'orcamento-da-tela-de-vendas' });
    const later = new PosQuotesFacade<unknown>({ ...d.facade.options, today: () => '2026-12-03' });
    const quotes = await later.list(scope, {});
    expect(Object.fromEntries(quotes.map((quote) => [quote.id, quote.status]))).toEqual({ [aberto.id]: 'aberto', [vencido.id]: 'expirado', [cancelado.id]: 'cancelado' });
  });

  it('"só os seus": a lista filtra pelo dono no repositório', async () => {
    const meu = (await d.facade.create(context('vendedor-1'), quoteInput())).quote;
    await d.facade.create(context('caixa-1'), quoteInput());
    expect((await d.facade.list(scope, { ownerIds: ['vendedor-1'] })).map((quote) => quote.id)).toEqual([meu.id]);
    expect(await d.facade.list(scope, { ownerIds: [] })).toEqual([]);
  });

  it('converter pelo caixa: marca convertido com a venda do PDV, sem venda nova nem conta a receber; repetir é o mesmo; outra venda é 409', async () => {
    const { quote } = await d.facade.create(context(), quoteInput());
    const saleId = randomUUID();
    const events: AuditEvent[] = [];
    const first = await d.facade.setStatus(context('vendedor-1', events), quote.id, { status: 'convertido', convertedSaleId: saleId });
    expect(first.changed).toBe(true);
    expect(first.quote).toMatchObject({ status: 'convertido', convertedSaleId: saleId });
    const doc = await d.sales.get(scope, quote.id);
    expect(doc!.status).toBe('convertido');
    expect(readPosQuoteMarker(doc!.internalNotes)?.convertedSaleId).toBe(saleId);
    expect(events.map((event) => event.action)).toEqual(['sales.quote.convert']);
    // Nada de venda nem financeiro em dobro: a venda é a do caixa.
    expect((await d.sales.list(scope, { kind: 'venda' })).total).toBe(0);
    expect(d.receivables.calls).toEqual([]);

    const again = await d.facade.setStatus(context(), quote.id, { status: 'convertido', convertedSaleId: saleId });
    expect(again.changed).toBe(false);
    await expect(d.facade.setStatus(context(), quote.id, { status: 'convertido', convertedSaleId: randomUUID() }))
      .rejects.toMatchObject({ code: 'POS_QUOTE_ALREADY_CONVERTED', statusCode: 409 });
    // Converter de novo pela tela de Vendas é recusado: a venda já existe (a do caixa).
    await expect(d.sales.convert(context(), quote.id, { to: 'venda', idempotencyKey: 'converter-de-novo-em-vendas' }))
      .rejects.toMatchObject({ code: 'SALES_QUOTE_CONVERTED_AT_POS', statusCode: 409 });
    expect((await d.sales.list(scope, { kind: 'venda' })).total).toBe(0);
    expect(d.receivables.calls).toEqual([]);
  });

  it('converter sem a venda do caixa: 422 POS_QUOTE_SALE_REQUIRED; orçamento cancelado não converte (409)', async () => {
    const { quote } = await d.facade.create(context(), quoteInput());
    await expect(d.facade.setStatus(context(), quote.id, { status: 'convertido' }))
      .rejects.toMatchObject({ code: 'POS_QUOTE_SALE_REQUIRED', statusCode: 422 });
    await d.facade.cancel(context(), quote.id);
    await expect(d.facade.setStatus(context(), quote.id, { status: 'convertido', convertedSaleId: randomUUID() }))
      .rejects.toMatchObject({ code: 'POS_QUOTE_NOT_OPEN', statusCode: 409 });
  });

  it('F2-FIX13: converter orçamento vencido (estado calculado "expirado", ainda gravado como enviado) é 409 POS_QUOTE_EXPIRED com mensagem clara; nada muda', async () => {
    const old = (await d.facade.create(context(), quoteInput({ validUntil: TODAY }))).quote;
    const later = new PosQuotesFacade<unknown>({ ...d.facade.options, today: () => '2026-12-10' });
    const failure = await later.setStatus(context(), old.id, { status: 'convertido', convertedSaleId: randomUUID() }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'POS_QUOTE_EXPIRED', statusCode: 409 });
    expect((failure as Error).message).toMatch(/venceu/u);
    expect((await d.sales.get(scope, old.id))!.status).toBe('enviado');
  });

  it('cancelar/excluir: vira recusado ("Excluído no PDV") e fica no histórico; repetir não muda; convertido não se exclui', async () => {
    const { quote } = await d.facade.create(context(), quoteInput());
    const cancelled = await d.facade.cancel(context(), quote.id);
    expect(cancelled).toMatchObject({ changed: true, quote: { status: 'cancelado' } });
    expect((await d.sales.get(scope, quote.id))!.status).toBe('recusado');
    expect((await d.facade.cancel(context(), quote.id)).changed).toBe(false);
    const viaPatch = await d.facade.setStatus(context(), quote.id, { status: 'cancelado' });
    expect(viaPatch.changed).toBe(false);

    const converted = (await d.facade.create(context(), quoteInput())).quote;
    await d.facade.setStatus(context(), converted.id, { status: 'convertido', convertedSaleId: randomUUID() });
    await expect(d.facade.cancel(context(), converted.id)).rejects.toMatchObject({ code: 'POS_QUOTE_CONVERTED', statusCode: 409 });
  });

  it('expirar: dentro da validade é 409; vencido grava expirado no domínio; "aberto" só confirma o que já está aberto', async () => {
    const valid = (await d.facade.create(context(), quoteInput())).quote;
    await expect(d.facade.setStatus(context(), valid.id, { status: 'expirado' })).rejects.toMatchObject({ code: 'POS_QUOTE_STILL_VALID', statusCode: 409 });
    expect((await d.facade.setStatus(context(), valid.id, { status: 'aberto' })).changed).toBe(false);

    const old = (await d.facade.create(context(), quoteInput({ validUntil: TODAY }))).quote;
    const later = new PosQuotesFacade<unknown>({ ...d.facade.options, today: () => '2026-12-10' });
    const expired = await later.setStatus(context(), old.id, { status: 'expirado' });
    expect(expired).toMatchObject({ changed: true, quote: { status: 'expirado' } });
    expect((await d.sales.get(scope, old.id))!.status).toBe('expirado');
    await expect(later.setStatus(context(), old.id, { status: 'aberto' })).rejects.toMatchObject({ code: 'POS_QUOTE_NOT_OPEN', statusCode: 409 });
  });

  it('a rota do PDV só mexe em orçamento do PDV: orçamento da tela de Vendas (ou id inexistente) é 404', async () => {
    const manual = await d.sales.create(context(), { kind: 'orcamento', partyId: d.cliente.id, items: [{ itemId: CORTE, quantity: '1' }], idempotencyKey: 'orcamento-manual-0001' });
    for (const id of [manual.id, randomUUID()]) {
      await expect(d.facade.setStatus(context(), id, { status: 'cancelado' })).rejects.toMatchObject({ code: 'POS_ADVANCED_RECORD_NOT_FOUND', statusCode: 404 });
      await expect(d.facade.cancel(context(), id)).rejects.toMatchObject({ code: 'POS_ADVANCED_RECORD_NOT_FOUND', statusCode: 404 });
    }
    expect((await d.sales.get(scope, manual.id))!.status).toBe('rascunho');
  });
});

/* ------------------------------------------------------------------------------------------------
 * Pela rota antiga do PDV (app de teste, sem banco)
 * ---------------------------------------------------------------------------------------------- */

const members = { 'admin-1': 'manager', 'vendedor-1': 'sales' } as const;
type Member = keyof typeof members;

async function token(actorId: Member): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: Partial<JwtClaimsPayload> = { tenantId: tenant, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ companyId: company, tenantId: tenant }] };
  return new SignJWT(payload).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
    .setSubject(actorId).setIssuedAt(now).setExpirationTime(now + 3_600).sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}

async function appWithDomain() {
  const d = await buildDomain();
  const ids = Object.keys(members) as Member[];
  const context = await buildTestApp({}, {
    billing: cobrancaComPlano('business', tenant, company),
    moduleAccess: new InMemoryWorkspaceModuleAccessService(new Set(['pos', 'inventory'])),
    sales: {
      receivables: d.receivables, commissions: d.commissions, inventory: new RecordingInventoryPort(), store: d.store,
      lookups: { parties: d.parties, catalog: d.catalog, pricing: d.pricing }, today: () => TODAY,
    },
    usersFallbackData: {
      users: ids.map((id) => ({ id, email: `${id}@exemplo.test`, status: 'active' as const, profile: { displayName: id }, createdAt: '2026-07-02T00:00:00.000Z', updatedAt: '2026-07-02T00:00:00.000Z' })),
    },
    membershipFallbackData: {
      tenantMemberships: ids.map((id) => ({ actorId: id, tenantId: tenant, role: 'operator', status: 'active' as const })),
      companyMemberships: ids.map((id) => ({ actorId: id, tenantId: tenant, companyId: company, role: members[id], status: 'active' as const })),
    },
  });
  // A fachada do app de teste sobre o MESMO armazenamento da API de vendas.
  context.app.posQuotes = d.facade;
  const writes = {
    create: vi.spyOn(context.app.workspaceRecords, 'create'),
    update: vi.spyOn(context.app.workspaceRecords, 'update'),
    delete: vi.spyOn(context.app.workspaceRecords, 'delete'),
  };
  // A trilha do caixa (pos-audit) continua no JSON do PDV: só ela pode ser gravada lá.
  writes.create.mockImplementation(async (input) => ({ ...input.data, id: randomUUID() }));
  vi.spyOn(context.app.workspaceRecords, 'list').mockImplementation(async () => ({ items: [], total: 0, page: 1, pageSize: 50 }));
  vi.spyOn(context.app.workspaceRecords, 'listAll').mockResolvedValue([]);
  return Object.assign(context, { d, writes });
}

async function send(app: FastifyInstance, actor: Member, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: Record<string, unknown>) {
  return app.inject({ method, url, headers: { authorization: `Bearer ${await token(actor)}` }, ...(payload === undefined ? {} : { payload }) });
}

function routePayload(key: string) {
  return { validUntil: '2026-12-09', items: [{ productId: CORTE, name: 'Corte', quantity: 1, unitPrice: 60 }], discount: 0, total: 60, idempotencyKey: key };
}

const seed = (app: FastifyInstance, key: string) => seedPosQuote(app, { tenantId: tenant, companyId: company }, 'vendedor-1', routePayload(key));

function quoteWritesTo(writes: { create: { mock: { calls: Array<[{ resource: string }]> } } }) {
  return writes.create.mock.calls.map(([input]) => input.resource).filter((resource) => resource !== 'pos-audit');
}

describe('F2-F2: rota /api/pos/advanced/quotes como fachada do domínio', () => {
  const contexts: Array<{ close: () => Promise<void> }> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (contexts.length) await contexts.pop()!.close();
  });

  it('orçamento do PDV aparece em GET /api/sales/documents?kind=orcamento com origem pdv; nada vai para pos-quotes; idempotente; criar pela rota antiga responde 410', async () => {
    const context = await appWithDomain();
    contexts.push(context);
    const legacy = await send(context.app, 'vendedor-1', 'POST', '/api/pos/advanced/quotes', routePayload('orcamento-rota-0001'));
    expect(legacy.statusCode, legacy.body).toBe(410);
    expect(legacy.json().error).toMatchObject({ code: 'RESOURCE_MOVED', details: { next: '/api/sales/documents' } });
    expect((await send(context.app, 'vendedor-1', 'GET', '/api/sales/documents?kind=orcamento')).json().data.items).toEqual([]);

    const quote = await seed(context.app, 'orcamento-rota-0001');
    expect(quote).toMatchObject({ number: '0001', status: 'aberto' });
    expect((await seed(context.app, 'orcamento-rota-0001')).id).toBe(quote.id);

    const listed = await send(context.app, 'vendedor-1', 'GET', '/api/sales/documents?kind=orcamento');
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json().data.items.map((item: { id: string; origin: string; status: string }) => [item.id, item.origin, item.status])).toEqual([[quote.id, 'pdv', 'enviado']]);

    // Repositório espião: nenhuma gravação no JSON antigo, nem da trilha do caixa.
    expect(context.writes.create).not.toHaveBeenCalled();
    expect(context.writes.update).not.toHaveBeenCalled();
    expect(context.writes.delete).not.toHaveBeenCalled();

    const advanced = await send(context.app, 'vendedor-1', 'GET', '/api/pos/advanced');
    expect(advanced.statusCode, advanced.body).toBe(200);
    expect(advanced.json().data.quotes.map((item: { id: string }) => item.id)).toEqual([quote.id]);
  });

  it('atualizar o status pela rota antiga reflete no domínio (cancelar → recusado; converter com a venda do caixa → convertido)', async () => {
    const context = await appWithDomain();
    contexts.push(context);
    const saleId = randomUUID();
    // FIX-F5-O4c (M1): a conversão busca a venda concluída pelo id (`findSale`), não mais pela lista inteira do caixa.
    const sale: PosSale = { id: saleId, registerId: randomUUID(), items: [], discount: 0, subtotal: 10, total: 10, payments: [], createdAt: '2026-12-14T10:00:00.000Z', status: 'concluida', synced: true };
    const findSale = vi.spyOn(context.app.pos, 'findSale').mockImplementation(async (_scope, id) => (id === saleId ? sale : undefined));
    const first = await seed(context.app, 'orcamento-rota-0002');
    const second = await seed(context.app, 'orcamento-rota-0003');

    const cancelled = await send(context.app, 'vendedor-1', 'PATCH', `/api/pos/advanced/quotes/${first.id}`, { status: 'cancelado' });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    expect(cancelled.json().data.status).toBe('cancelado');
    expect((await send(context.app, 'vendedor-1', 'GET', `/api/sales/documents/${first.id}`)).json().data.status).toBe('recusado');

    const noSale = await send(context.app, 'vendedor-1', 'PATCH', `/api/pos/advanced/quotes/${second.id}`, { status: 'convertido' });
    expect(noSale.statusCode, noSale.body).toBe(422);
    expect(noSale.json().error.code).toBe('POS_QUOTE_SALE_REQUIRED');
    const unknownSale = await send(context.app, 'vendedor-1', 'PATCH', `/api/pos/advanced/quotes/${second.id}`, { status: 'convertido', convertedSaleId: randomUUID() });
    expect(unknownSale.statusCode, unknownSale.body).toBe(422);
    expect(unknownSale.json().error.code).toBe('POS_QUOTE_SALE_NOT_FOUND');

    const converted = await send(context.app, 'vendedor-1', 'PATCH', `/api/pos/advanced/quotes/${second.id}`, { status: 'convertido', convertedSaleId: saleId });
    expect(converted.statusCode, converted.body).toBe(200);
    expect(converted.json().data).toMatchObject({ status: 'convertido', convertedSaleId: saleId });
    // Só as duas buscas pelo id (a desconhecida e a da venda), com o escopo da empresa da sessão.
    expect(findSale.mock.calls.map(([target, id]) => [target.tenantId, target.companyId, id === saleId])).toEqual([[tenant, company, false], [tenant, company, true]]);
    expect((await send(context.app, 'vendedor-1', 'GET', `/api/sales/documents/${second.id}`)).json().data.status).toBe('convertido');
    // Converter de novo em Vendas: 409 (a venda já existe, é a do caixa); nenhuma venda nova.
    const again = await send(context.app, 'vendedor-1', 'POST', `/api/sales/documents/${second.id}/convert`, { to: 'venda', idempotencyKey: 'converter-em-vendas-0001' });
    expect(again.statusCode, again.body).toBe(409);
    expect(again.json().error.code).toBe('SALES_QUOTE_CONVERTED_AT_POS');
    expect(context.d.receivables.calls).toEqual([]);

    // Excluir pela rota antiga: 410 com o caminho novo (F7-LOTE-IA); o convertido continua convertido.
    const removeConverted = await send(context.app, 'admin-1', 'DELETE', `/api/pos/advanced/quotes/${second.id}`);
    expect(removeConverted.statusCode, removeConverted.body).toBe(410);
    expect((await send(context.app, 'vendedor-1', 'GET', `/api/sales/documents/${second.id}`)).json().data.status).toBe('convertido');
    expect(quoteWritesTo(context.writes)).toEqual([]);
    expect(context.writes.update).not.toHaveBeenCalled();
    expect(context.writes.delete).not.toHaveBeenCalled();
  });

  it('excluir pela rota antiga: 410 com o caminho novo e nada muda; pelo caminho novo o orçamento vira recusado', async () => {
    const context = await appWithDomain();
    contexts.push(context);
    const quote = await seed(context.app, 'orcamento-rota-0004');
    const current = async () => (await send(context.app, 'vendedor-1', 'GET', `/api/sales/documents/${quote.id}`)).json().data.status as string;
    // O vendedor não tem "vendas: excluir" (como antes): 403 antes de tudo; ele cancela pelo PATCH.
    const denied = await send(context.app, 'vendedor-1', 'DELETE', `/api/pos/advanced/quotes/${quote.id}`);
    expect(denied.statusCode, denied.body).toBe(403);
    expect(denied.json().error.code).toBe('ACCESS_ACTION_DENIED');
    const removed = await send(context.app, 'admin-1', 'DELETE', `/api/pos/advanced/quotes/${quote.id}`);
    expect(removed.statusCode, removed.body).toBe(410);
    const next = `/api/sales/documents/${quote.id}/status`;
    expect(removed.json().error).toMatchObject({ code: 'RESOURCE_MOVED', details: { next } });
    expect(await current()).toBe('enviado');
    const refused = await send(context.app, 'vendedor-1', 'POST', next, { status: 'recusado' });
    expect(refused.statusCode, refused.body).toBe(200);
    expect(await current()).toBe('recusado');
    expect(context.writes.delete).not.toHaveBeenCalled();
  });
});
