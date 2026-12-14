import { readFileSync } from 'node:fs';

import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { PosFinanceLedgerService } from '../api/src/finance/pos-finance-ledger.service.js';
import { InMemoryStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { normalizeNewLot } from '../api/src/inventory/ledger/lot-upsert.js';
import { InMemorySalesInventoryReads, SalesInventoryAdapter } from '../api/src/inventory/sales-inventory.adapter.js';
import { createAuditTrailService, registerAuditTrailRoutes } from '../api/src/plugins/audit-trail.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { inMemoryInventoryV2Backend } from '../api/src/plugins/inventory-v2.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { P as PURCHASE, accessWith } from './helpers/purchase-fixtures.js';
import { STOCKKEEPER, newKey, receiptFixture } from './helpers/purchase-receipt-fixtures.js';

import type { FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditTrailInsertRow, AuditTrailListedEvent, AuditTrailQueryRepository, AuditTrailRepository, AuditTrailScope } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { InventoryLedgerError, LedgerAuditEvent, RoundedToZeroComponent, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';
import type { SalesDocument } from '../shared/src/sales.js';
import '../api/src/plugins/auth.js';

/*
 * Junção F5 onda 3 — itens de ESTOQUE da auditoria F5-O2 (RED antes da correção, GREEN depois). Em memória; as provas no
 * Postgres real (PDV antigo com a trilha do componente zerado, estorno no depósito/lote do original, cursor contra o banco)
 * estão em f5-juncao-o3.integration.test.ts.
 *   (a) trilha `inventory.component.rounded_to_zero` gravada também quando NENHUMA linha física sai (kit todo zerado);
 *   (b) estorno com `reversesMovementId` exige o depósito e o lote do movimento original (salvo legado sem depósito);
 *   (c) `LedgerSqlClient` só aceita transação; (d) nada de `id::text IN (…)` no repositório do razão;
 *   (e) cursor do extrato fora do formato → 422 INVENTORY_REQUEST_INVALID (nunca erro do banco);
 *   (f) a trilha do estoque não mostra valor a quem não pode ver custo (R-F5-08);
 *   (g) estorno de movimento já estornado com OUTRA chave → 409 (não "repetido");
 *   (h) fornecedor do lote só UUID (36 hífens não passam) → 422;
 *   (8) PDV antigo: "pagamentos ≠ total" em português, o mesmo código, e pagamento acima do total continua recusado.
 */
const scope = { tenantId: 'tenant-o3', companyId: 'empresa-o3' };
const ACTOR = 'user-estoque-o3';
const P = '10000000-0000-4000-8000-0000000000a1';
const LOTE = '10000000-0000-4000-8000-0000000000a2';
const KIT = '10000000-0000-4000-8000-0000000000a3';
const COMPONENTE = '10000000-0000-4000-8000-0000000000a4';
const MAIN = '20000000-0000-4000-8000-0000000000b1';
const BACK = '20000000-0000-4000-8000-0000000000b2';
const ENGLISH = /\b(the|is|was|not|already|required|invalid|must|match|payment|allocation)\b/iu;
const src = (path: string) => readFileSync(new URL(`../api/src/${path}`, import.meta.url), 'utf8');

function ledgerSetup() {
  const repository = new InMemoryStockLedgerRepository();
  repository.seedProduct(scope, { productId: P, name: 'Caneta SINTETICO' });
  repository.seedProduct(scope, { productId: LOTE, name: 'Leite SINTETICO', tracksLots: true, tracksExpiry: true });
  repository.seedProduct(scope, { productId: KIT, name: 'Kit SINTETICO', type: 'kit' });
  repository.seedProduct(scope, { productId: COMPONENTE, name: 'Parafuso SINTETICO' });
  repository.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
  repository.seedLocation(scope, { id: BACK, code: 'FUNDOS' });
  const service = new StockLedgerService(repository, { today: () => '2026-12-13' });
  const post = (requests: StockMovementRequest[], options: Parameters<typeof service.post>[4] = {}) => repository.transaction((tx) => service.post(tx, scope, ACTOR, requests, options));
  return { repository, service, post };
}

let sequence = 0;
const key = (label: string) => `o3:${label}:${(sequence += 1)}`;
const errorOf = async (work: Promise<unknown>) => work.then(() => null, (error: unknown) => error as InventoryLedgerError);

describe('(a) trilha do componente de kit que arredonda para 0,000', () => {
  const zero: RoundedToZeroComponent = {
    kitProductId: KIT, componentProductId: COMPONENTE, qtyMilli: 1, factor4: 1, exactQuantity: '0.0000001', origin: { kind: 'pdv_venda', id: 'venda-o3', lineId: KIT },
  };

  it('o razão grava a trilha mesmo sem nenhuma linha física (kit todo zerado), na transação recebida', async () => {
    const { post } = ledgerSetup();
    const audits: LedgerAuditEvent[] = [];
    const posted = await post([], { roundedToZero: [zero], audit: async (event) => { audits.push(event); } });
    expect(posted).toEqual([]);
    expect(audits).toEqual([expect.objectContaining({ action: 'inventory.component.rounded_to_zero', resource: 'inventory_stock_movements', recordId: `pdv_venda:venda-o3:${COMPONENTE}` })]);
  });

  it('Vendas: venda de kit cujo único componente arredonda para 0,000 grava a trilha (e nada sai do estoque)', async () => {
    const { repository, service } = ledgerSetup();
    const audits: LedgerAuditEvent[] = [];
    const kits = new Map([[KIT.toLowerCase(), [{ productId: COMPONENTE, factor4: 1 }]]]);
    const adapter = new SalesInventoryAdapter<unknown>({
      ledger: service, reads: new InMemorySalesInventoryReads(repository, { scope, kits, actorId: ACTOR }), audit: async (event) => { audits.push(event); },
    });
    const sale = {
      id: '30000000-0000-4000-8000-0000000000c1', kind: 'venda', status: 'confirmada', origin: 'manual', number: 7, sourceDocumentId: null,
      items: [{ id: 'linha-1', itemId: KIT, variantId: null, quantity: '0.001', description: 'Kit SINTETICO' }],
    } as unknown as SalesDocument;
    await repository.transaction((tx) => adapter.onSaleConfirmed(tx, sale));
    expect(repository.movements(scope)).toEqual([]);
    expect(audits.map((event) => [event.action, event.recordId])).toEqual([['inventory.component.rounded_to_zero', `venda:${sale.id}:${COMPONENTE}`]]);
  });
});

describe('(b) estorno no depósito e no lote do movimento original', () => {
  it('estorno de venda em OUTRO depósito → 422 e nada gravado; no mesmo depósito passa', async () => {
    const { repository, post } = ledgerSetup();
    await post([{ kind: 'purchase_receipt', productId: P, locationId: MAIN, lotId: null, qtyMilli: 5_000, valueCents: 5_000, origin: { kind: 'teste', id: 'c1' }, effectKey: key('e'), reason: 'Compra' }]);
    const [out] = await post([{ kind: 'sale_output', productId: P, locationId: MAIN, lotId: null, qtyMilli: 2_000, origin: { kind: 'venda', id: 'v1' }, effectKey: key('s'), reason: 'Venda' }]);
    const before = repository.movements(scope).length;
    const wrong = await errorOf(post([{ kind: 'sale_reversal', productId: P, locationId: BACK, lotId: null, qtyMilli: 2_000, reversesMovementId: out!.id, origin: { kind: 'venda', id: 'v1' }, effectKey: key('r'), reason: 'Cancelada' }]));
    expect(wrong).toMatchObject({ code: 'INVENTORY_REQUEST_INVALID', statusCode: 422 });
    expect(wrong!.message).toContain('mesmo depósito');
    expect(wrong!.message).not.toMatch(ENGLISH);
    expect(repository.movements(scope)).toHaveLength(before);
    const [right] = await post([{ kind: 'sale_reversal', productId: P, locationId: MAIN, lotId: null, qtyMilli: 2_000, reversesMovementId: out!.id, origin: { kind: 'venda', id: 'v1' }, effectKey: key('r'), reason: 'Cancelada' }]);
    expect(right).toMatchObject({ locationId: MAIN.toLowerCase(), qtyMilli: 2_000, valueCents: 2_000 });
  });

  it('estorno de venda com OUTRO lote → 422; sem lote, volta para o lote da saída', async () => {
    const { repository, post } = ledgerSetup();
    const [a] = await post([{ kind: 'purchase_receipt', productId: LOTE, locationId: MAIN, lotId: null, newLot: { code: 'L-A', expiresOn: '2027-06-30' }, qtyMilli: 3_000, valueCents: 3_000, origin: { kind: 'teste', id: 'c2' }, effectKey: key('e'), reason: 'Compra' }]);
    const [b] = await post([{ kind: 'purchase_receipt', productId: LOTE, locationId: MAIN, lotId: null, newLot: { code: 'L-B', expiresOn: '2027-07-30' }, qtyMilli: 3_000, valueCents: 3_000, origin: { kind: 'teste', id: 'c3' }, effectKey: key('e'), reason: 'Compra' }]);
    const [out] = await post([{ kind: 'sale_output', productId: LOTE, locationId: MAIN, lotId: a!.lotId, qtyMilli: 1_000, origin: { kind: 'venda', id: 'v2' }, effectKey: key('s'), reason: 'Venda' }]);
    const wrong = await errorOf(post([{ kind: 'sale_reversal', productId: LOTE, locationId: MAIN, lotId: b!.lotId, qtyMilli: 1_000, reversesMovementId: out!.id, origin: { kind: 'venda', id: 'v2' }, effectKey: key('r'), reason: 'Cancelada' }]));
    expect(wrong).toMatchObject({ code: 'INVENTORY_REQUEST_INVALID', statusCode: 422 });
    expect(wrong!.message).toContain('lote');
    const [right] = await post([{ kind: 'sale_reversal', productId: LOTE, locationId: MAIN, lotId: null, qtyMilli: 1_000, reversesMovementId: out!.id, origin: { kind: 'venda', id: 'v2' }, effectKey: key('r'), reason: 'Cancelada' }]);
    expect(right!.lotId).toBe(a!.lotId);
    expect(repository.balanceRows(scope).find((row) => row.lotId === a!.lotId)).toMatchObject({ onHandMilli: 3_000 });
  });
});

describe('(c)/(d) repositório do razão: só transação e lista de UUID tipada', () => {
  const repository = src('inventory/ledger/stock-ledger.repository.ts');

  it('LedgerSqlClient é a transação (nunca o cliente sem transação)', () => {
    expect(repository).toMatch(/export type LedgerSqlClient = DatabaseTransaction;/u);
    expect(repository).not.toMatch(/LedgerSqlClient = [^;]*DatabaseClient/u);
  });

  it('nenhum `::text IN (` no repositório do razão (caminho quente usa = ANY($::uuid[]))', () => {
    expect(repository.match(/::text IN \(/gu) ?? []).toEqual([]);
    expect(repository).toMatch(/= ANY\(\$\{uuidList\(/u);
  });
});

describe('(h) fornecedor do lote novo', () => {
  it('36 hífens (ou texto que não é UUID) → 422 INVENTORY_REQUEST_INVALID; UUID passa', async () => {
    for (const supplierPartyId of ['-'.repeat(36), 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaaa'.slice(0, 36).replace(/a/gu, 'g')]) {
      expect(() => normalizeNewLot(LOTE, { code: 'L-1', expiresOn: '2027-01-01', supplierPartyId })).toThrow(expect.objectContaining({ code: 'INVENTORY_REQUEST_INVALID' }));
    }
    const { post } = ledgerSetup();
    const error = await errorOf(post([{ kind: 'purchase_receipt', productId: LOTE, locationId: MAIN, lotId: null, newLot: { code: 'L-X', expiresOn: '2027-01-01', supplierPartyId: '-'.repeat(36) },
      qtyMilli: 1_000, valueCents: 100, origin: { kind: 'teste', id: 'h' }, effectKey: key('h'), reason: 'Compra' }]));
    expect(error).toMatchObject({ code: 'INVENTORY_REQUEST_INVALID', statusCode: 422 });
    expect(normalizeNewLot(LOTE, { code: 'L-1', supplierPartyId: '30000000-0000-4000-8000-0000000000D1' }).supplierPartyId).toBe('30000000-0000-4000-8000-0000000000D1');
  });
});

/* ------------------------------------------------------------------------------------------------
 * Rotas do razão v2 (e, g)
 * ---------------------------------------------------------------------------------------------- */

const MEMBER_SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const KEY = (label: string) => `chave-idempotencia-o3-${label}-0123456789`;
const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

async function routeFixture() {
  const repository = new InMemoryStockLedgerRepository();
  repository.seedProduct(MEMBER_SCOPE, { productId: P, name: 'Caneta SINTETICO' });
  repository.seedLocation(MEMBER_SCOPE, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
  const members = accessTestMemberData();
  const context = await buildTestApp({}, { ...members, inventoryV2: { backend: inMemoryInventoryV2Backend(repository), audit: { record: async () => undefined } } });
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => preset((request.actor?.id ?? '') as AccessTestMember));
  fixtures.push({ close: () => context.close() });
  const send = (method: HttpMethod, url: string, payload?: unknown) => sendAs(context.app, 'dono-1', { method, url, ...(payload === undefined ? {} : { payload }) });
  return { send, repository };
}

const cursorOf = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');

describe('(e) cursor do extrato', () => {
  it.each([
    ['instante que não é data', { c: 'lixo', i: '10000000-0000-4000-8000-000000000001' }],
    ['data impossível', { c: '2026-02-30 10:00:00.123456+00', i: '10000000-0000-4000-8000-000000000001' }],
    ['id que não é UUID', { c: '2026-12-13 10:00:00.123456+00', i: 'nao-e-uuid' }],
  ])('%s → 422 INVENTORY_REQUEST_INVALID em português', async (_label, cursor) => {
    const { send } = await routeFixture();
    const response = await send('GET', `/api/inventory/v2/movements?cursor=${cursorOf(cursor)}`);
    expect(response.statusCode).toBe(422);
    expect(errorCode(response.body)).toBe('INVENTORY_REQUEST_INVALID');
    expect(response.json().error.message).toContain('Cursor do extrato');
  });

  it('o cursor que a própria rota devolve continua valendo', async () => {
    const { send } = await routeFixture();
    for (let index = 0; index < 3; index += 1) {
      await send('POST', '/api/inventory/v2/movements', { idempotencyKey: KEY(`e${index}`), kind: 'entry', productId: P, locationId: MAIN, qtyMilli: 1_000 + index, valueCents: 100, reason: 'Compra SINTETICO' });
    }
    const page1 = (await send('GET', '/api/inventory/v2/movements?limit=2')).json().data;
    const page2 = await send('GET', `/api/inventory/v2/movements?limit=2&cursor=${page1.nextCursor}`);
    expect(page2.statusCode).toBe(200);
    expect(page2.json().data.items.map((item: { inQtyMilli: number }) => item.inQtyMilli)).toEqual([1_000]);
  });
});

describe('(g) estorno repetido com outra chave', () => {
  it('mesma chave → 200 repetido; OUTRA chave depois do estorno → 409 INVENTORY_MOVEMENT_ALREADY_REVERSED', async () => {
    const { send, repository } = await routeFixture();
    await send('POST', '/api/inventory/v2/movements', { idempotencyKey: KEY('g0'), kind: 'entry', productId: P, locationId: MAIN, qtyMilli: 4_000, valueCents: 4_000, reason: 'Compra' });
    const out = (await send('POST', '/api/inventory/v2/movements', { idempotencyKey: KEY('g1'), kind: 'output', productId: P, locationId: MAIN, qtyMilli: 1_000, reason: 'Perda' })).json();
    const id = out.data.movements[0].id;
    const preview = (await send('GET', `/api/inventory/v2/movements/${id}/reverse-preview`)).json().data;
    const first = await send('POST', `/api/inventory/v2/movements/${id}/reverse`, { idempotencyKey: KEY('r1'), previewHash: preview.previewHash, reason: 'Lançado errado' });
    expect(first.statusCode).toBe(201);
    const repeat = await send('POST', `/api/inventory/v2/movements/${id}/reverse`, { idempotencyKey: KEY('r1'), previewHash: preview.previewHash, reason: 'Lançado errado' });
    expect(repeat.statusCode).toBe(200);
    expect(repeat.json().data.replayed).toBe(true);
    const other = await send('POST', `/api/inventory/v2/movements/${id}/reverse`, { idempotencyKey: KEY('r2'), previewHash: preview.previewHash, reason: 'De novo' });
    expect(other.statusCode).toBe(409);
    expect(errorCode(other.body)).toBe('INVENTORY_MOVEMENT_ALREADY_REVERSED');
    expect(other.json().error.message).not.toMatch(ENGLISH);
    expect(repository.movements(MEMBER_SCOPE).filter((row) => row.reversesMovementId === id)).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------------------------------------
 * (f) trilha: custo do estoque só para quem pode ver custo
 * ---------------------------------------------------------------------------------------------- */

class MemoryAuditStore implements AuditTrailRepository, AuditTrailQueryRepository {
  readonly events: AuditTrailListedEvent[] = [];
  async insert(row: AuditTrailInsertRow): Promise<void> { this.add(row); }
  add(row: AuditTrailInsertRow): void {
    const id = `00000000-0000-4000-8000-${String(this.events.length + 1).padStart(12, '0')}`;
    this.events.push({ ...row, id, occurredAt: new Date('2026-12-13T12:00:00Z'), cursor: { occurredAt: '2026-12-13T12:00:00.000000Z', id } });
  }
  async listByRecord(): Promise<never[]> { return []; }
  async list(target: AuditTrailScope) {
    return this.events.filter((event) => event.tenantId === target.tenantId && event.companyId === target.companyId);
  }
}

async function auditApp(grants: EffectiveAccess['grants']) {
  const tenant = 'tenant-o3f';
  const company = 'company-o3f';
  const store = new MemoryAuditStore();
  store.add({
    tenantId: tenant, companyId: company, actorId: 'user-dono', actorKind: 'user', action: 'inventory.movement.create', resource: 'inventory_stock_movements',
    recordId: 'mov-1', summary: 'Movimento manual entry de 1000 milésimos no estoque.', requestId: null, ipHash: null,
    changes: { qtyMilli: [null, 1_000], valueCents: [null, 123_456], costDifferenceCents: [null, 7], detalhe: [null, { valueCents: 999_999, lote: 'L-1' }] },
  });
  store.add({
    tenantId: tenant, companyId: company, actorId: 'user-dono', actorKind: 'user', action: 'inventory.transfer.complete', resource: 'inventory_transfers',
    recordId: 'tr-1', summary: 'Transferência concluída.', requestId: null, ipHash: null, changes: { valueCents: [null, 55_555], status: ['rascunho', 'concluida'] },
  });
  const access = new InMemoryAccessRepository();
  const profile = access.addProfile({ tenantId: tenant, companyId: company }, { name: 'Estoquista auditor', grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
  access.addMember({ tenantId: tenant, companyId: company }, { userId: 'user-estoquista', companyRole: 'accountant', tenantRole: 'accountant', accessProfileId: profile });
  const app = Fastify();
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.addHook('onRequest', async (request) => {
    request.authenticated = true;
    request.actor = { id: 'user-estoquista', role: 'accountant', tenantId: tenant, companyId: company, companyIds: [company] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: 'user-estoquista', tenantId: tenant, companyId: company, tenantMembership: { tenantId: tenant, actorId: 'user-estoquista', role: 'accountant', status: 'active' },
      tenantRole: 'accountant', companyRole: 'accountant', status: 'active', allowedCompanyIds: [company], roles: ['accountant'],
    } as FastifyRequest['membershipContext'];
  });
  await registerErrorHandlerPlugin(app);
  await registerAuditTrailRoutes(app, ConfigService.fromEnv(validEnv()), { repository: store, queryRepository: store, accessService: new AccessService(access) });
  await app.ready();
  fixtures.push({ close: () => app.close() });
  return app;
}

describe('(f) trilha do estoque e custo (R-F5-08)', () => {
  it('quem vê a área do estoque mas NÃO pode ver custo recebe a trilha sem nenhum campo de valor (nem aninhado)', async () => {
    const app = await auditApp([{ resource: 'audit', actions: ['view'], ownOnly: false }, { resource: 'inventory', actions: ['view'], ownOnly: false }]);
    const response = await app.inject({ method: 'GET', url: '/api/audit' });
    expect(response.statusCode).toBe(200);
    const items = response.json().data.items as Array<{ resource: string; changes: Record<string, unknown> | null; restricted: boolean }>;
    const serialized = JSON.stringify(items);
    for (const secret of ['123456', '999999', '55555', 'costDifferenceCents']) expect(serialized, secret).not.toContain(secret);
    const movement = items.find((item) => item.resource === 'inventory_stock_movements')!;
    expect(movement.restricted).toBe(false);
    expect(movement.changes).toMatchObject({ qtyMilli: [null, 1_000], detalhe: [null, { lote: 'L-1' }] });
    expect(items.find((item) => item.resource === 'inventory_transfers')!.changes).toEqual({ status: ['rascunho', 'concluida'] });
  });

  it('quem pode ver custo (estoque: editar) recebe o valor', async () => {
    const app = await auditApp([{ resource: 'audit', actions: ['view'], ownOnly: false }, { resource: 'inventory', actions: ['view', 'edit'], ownOnly: false }]);
    const items = (await app.inject({ method: 'GET', url: '/api/audit' })).json().data.items as Array<{ resource: string; changes: Record<string, unknown> }>;
    expect(items.find((item) => item.resource === 'inventory_stock_movements')!.changes).toMatchObject({ valueCents: [null, 123_456], costDifferenceCents: [null, 7] });
  });

  it('createAuditTrailService segue exportado (a rota usa o serviço padrão)', () => {
    expect(typeof createAuditTrailService).toBe('function');
  });
});

/* ------------------------------------------------------------------------------------------------
 * (7) regra de unidade do brief no recebimento da C2
 * ---------------------------------------------------------------------------------------------- */

describe('(7) recebimento (C2) e a regra de unidade: lista vazia = só registros sem unidade', () => {
  it('membro SEM unidade não vê (nem por id, nem na lista) o recebimento de uma unidade; quem tem a unidade e o dono veem', async () => {
    const f = receiptFixture();
    const order = await f.approvedOrder({ supplierPartyId: PURCHASE.supplierA, locationId: PURCHASE.unitLocation, lines: [{ productId: PURCHASE.productA, qtyMilli: 1_000, unitPriceCents: 100 }] },
      undefined, [PURCHASE.unit]);
    const { receipt } = await f.receipts.start(f.ctx('estoquista-1', STOCKKEEPER, { businessUnitIds: [PURCHASE.unit] }), { purchaseOrderId: order.id, supplierPartyId: PURCHASE.supplierA, locationId: PURCHASE.unitLocation }, newKey('rec'));
    expect(receipt.businessUnitId).toBe(PURCHASE.unit);
    const withoutUnit = f.ctx('outro-1', STOCKKEEPER, { businessUnitIds: [] });
    await expect(f.receipts.get(withoutUnit, receipt.id)).rejects.toMatchObject({ code: 'PURCHASE_RECEIPT_NOT_FOUND', statusCode: 404 });
    expect((await f.receipts.list(withoutUnit)).items.map((item) => item.id)).not.toContain(receipt.id);
    expect((await f.receipts.get(f.ctx('estoquista-1', STOCKKEEPER, { businessUnitIds: [PURCHASE.unit] }), receipt.id)).id).toBe(receipt.id);
    expect((await f.receipts.list(f.ctx('dono-1', accessWith(['view'], { owner: true }), { businessUnitIds: [] }))).items.map((item) => item.id)).toContain(receipt.id);
  });
});

/* ------------------------------------------------------------------------------------------------
 * (8) PDV antigo: mensagem do rateio em português
 * ---------------------------------------------------------------------------------------------- */

describe('(8) PDV antigo: pagamentos diferentes do total', () => {
  const sale = { tenantId: '11111111-1111-4111-8111-111111111111', companyId: '22222222-2222-4222-8222-222222222222', saleId: '33333333-3333-4333-8333-333333333333', actorId: 'user-caixa' };
  const fakeDb = () => ({ execute: vi.fn().mockResolvedValue({ rows: [] }) }) as unknown as DatabaseTransaction;

  it.each([['a menos', 9.98], ['a mais (troco não é gravado pelo caminho antigo)', 12]])('pagamento %s → 409 POS_FINANCE_ALLOCATION_MISMATCH em português', async (_label, amount) => {
    const error = await new PosFinanceLedgerService().recordSale({ ...sale, db: fakeDb(), effectKey: `sale:o3:${amount}`, total: 10, payments: [{ method: 'dinheiro', amount }] })
      .then(() => null, (failure: unknown) => failure as { code: string; statusCode: number; message: string });
    expect(error).toMatchObject({ code: 'POS_FINANCE_ALLOCATION_MISMATCH', statusCode: 409 });
    expect(error!.message).toMatch(/pagamentos/iu);
    expect(error!.message).not.toMatch(ENGLISH);
  });
});
