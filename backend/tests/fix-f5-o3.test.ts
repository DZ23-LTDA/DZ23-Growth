import { readFileSync, readdirSync } from 'node:fs';

import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { AuditTrailService } from '../api/src/audit-trail/index.js';
import { auditChangesForCost } from '../api/src/audit-trail/audit-visibility.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { PosFinanceLedgerService } from '../api/src/finance/pos-finance-ledger.service.js';
import { InMemoryStockLedgerRepository, reconcileCompanyInventory } from '../api/src/inventory/ledger/index.js';
import { SALES_INVENTORY_SKIPPED_ORIGINS, createInMemorySalesInventoryAdapter } from '../api/src/inventory/sales-inventory.adapter.js';
import { InMemoryInventoryHoldRepository, InventoryReservationService } from '../api/src/inventory/reservations/index.js';
import { registerAuditTrailRoutes } from '../api/src/plugins/audit-trail.js';
import { shapeConfirmedMovements } from '../api/src/purchases/receipts/receipt.service.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { CardTerminalError, containsCardNumber, sanitizeAuthorization } from '../api/src/pos/tef/card-terminal.port.js';
import { nonOverlappingTick } from '../api/src/scheduler/operations-worker.runtime.js';
import { SALES_ORIGINS } from '../shared/src/sales.js';
import { validEnv } from './helpers/env.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { P as PURCHASE, PURCHASE_SCOPE } from './helpers/purchase-fixtures.js';
import { STOCKKEEPER, newKey, receiptFixture } from './helpers/purchase-receipt-fixtures.js';

import type { FastifyRequest } from 'fastify';
import type { AuditRequest, AuditTrailInsertRow, AuditTrailListedEvent, AuditTrailQueryRepository, AuditTrailRepository, AuditTrailScope } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { LedgerAuditEvent, ReconciliationSnapshot } from '../api/src/inventory/ledger/index.js';
import type { SalesDocument } from '../shared/src/sales.js';
import '../api/src/plugins/auth.js';

/*
 * FIX-F5-O3 (auditoria da onda 3 da F5): provas sem banco (as do Postgres real estão nos arquivos *.integration.test.ts de
 * cada área e em f5-downs-autocommit.integration.test.ts). Cartão de teste SINTÉTICO (4111 1111 1111 1111, número público de
 * teste); nada de dado real.
 */
const root = new URL('../', import.meta.url);
const src = (path: string) => readFileSync(new URL(`api/src/${path}`, root), 'utf8');
const TEST_CARD = '4111111111111111';

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

/* ------------------------------------------------------------------------------------------------
 * M1 — número de cartão FORMATADO (espaço, hífen, ponto, dois-pontos) também é cartão
 * ---------------------------------------------------------------------------------------------- */

describe('M1: TEF — número de cartão com separadores', () => {
  const approved = (overrides: Record<string, unknown>) => ({
    status: 'aprovada', transactionRef: 'SIM-REF-0001', amountCents: 1_000, nsu: 'NSU123', authorizationCode: 'A1B2C3', brand: 'VISA', cardLast4: '1111', ...overrides,
  });
  const incerta = (raw: unknown) => {
    try {
      sanitizeAuthorization(raw, 1_000);
    } catch (error) {
      return error as CardTerminalError;
    }
    throw new Error('a resposta passou');
  };

  it('containsCardNumber acha o cartão com espaço, hífen, ponto ou dois-pontos entre os grupos (Luhn e bandeira 2–6 mantidos)', () => {
    for (const formatted of ['4111 1111 1111 1111', '4111-1111-1111-1111', '4111.1111.1111.1111', '4111:1111:1111:1111',
      'pedido:20261213:4111-1111-1111-1111']) {
      expect(containsCardNumber(formatted), formatted).toBe(true);
    }
    // Não é cartão: dígito verificador errado, id por época (começa com 1), data e hora, 20 dígitos colados, NSU curto.
    // FIX-F5-O3b (R3): formatado só conta nos formatos de cartão com o MESMO separador — separadores misturados e grupos de 2
    // (antes "cartão") passam a não ser (o corpus completo: tests/fixtures/tef/cartao-corpus.SINTETICO.json).
    for (const plain of ['4111-1111-1111-1112', '1765-5840-0000-0', 'Recusado em 13/12/2026 às 12:30:45', '41111111111111111111', 'NSU 123-456', '2026-12-13',
      'ref 4111-1111 1111.1111 x', '41 11 11 11 11 11 11 11']) {
      expect(containsCardNumber(plain), plain).toBe(false);
    }
  });

  it('referência da transação com cartão formatado → incerta, sem gravar nem mostrar o número', () => {
    for (const transactionRef of ['REF-4111-1111-1111-1111', '4111.1111.1111.1111', 'SIM:4111:1111:1111:1111']) {
      const error = incerta(approved({ transactionRef }));
      expect(error).toBeInstanceOf(CardTerminalError);
      expect(error.failure, transactionRef).toBe('incerto');
      expect(error.message).not.toMatch(/4111/u);
    }
  });

  it('motivo da recusa com cartão formatado → texto padrão; bandeira com cartão → nula; o resto passa', () => {
    for (const declineReason of ['Cartão 4111 1111 1111 1111 bloqueado', 'cartao 4111-1111-1111-1111']) {
      const result = sanitizeAuthorization({ status: 'negada', transactionRef: 'SIM-REF-0002', amountCents: 1_000, declineReason }, 1_000);
      expect(result.declineReason, declineReason).toBe('Cobrança recusada pela maquininha.');
    }
    expect(sanitizeAuthorization({ status: 'negada', transactionRef: 'SIM-REF-0003', amountCents: 1_000, declineReason: 'Saldo insuficiente às 12:30' }, 1_000).declineReason)
      .toBe('Saldo insuficiente às 12:30');
    expect(sanitizeAuthorization(approved({ brand: '4111 1111 1111 1111' }), 1_000).brand).toBeNull();
    expect(sanitizeAuthorization(approved({ brand: 'visa' }), 1_000).brand).toBe('VISA');
    expect(sanitizeAuthorization(approved({}), 1_000).transactionRef).toBe('SIM-REF-0001');
  });

  it('o banco usa a MESMA regra (separadores normalizados) no nsu, na referência, no motivo e na bandeira', () => {
    const up = src('database/migration/scripts/20261213000450_f5_transacoes_cartao.sql');
    const fn = up.slice(up.indexOf('CREATE FUNCTION dz23_private.f5_contains_card_number'), up.indexOf('ALTER FUNCTION dz23_private.f5_contains_card_number'));
    // FIX-F5-O3b (R3): a regra nova (grupo a grupo, mesmo separador, formatos de cartão); a prova da equivalência é o corpus.
    expect(fn).toContain("'([0-9]+)([^0-9]*)'");
    expect(fn).toContain("'^[ .:/_,-]+$'");
    for (const column of ['nsu', 'provider_ref', 'decline_reason', 'brand']) {
      const check = new RegExp(`CONSTRAINT pos_card_transactions_${column}_check CHECK[^\\n]*(?:\\n[^\\n]*){0,2}dz23_private\\.f5_contains_card_number\\(${column}\\)`, 'u');
      expect(up, column).toMatch(check);
    }
    expect(up).toContain("dz23_private.f5_contains_card_number('4111-1111-1111-1111') IS NOT TRUE");
    expect(up).toContain("dz23_private.f5_contains_card_number('4111 1111 1111 1111') IS NOT TRUE");
    expect(containsCardNumber(TEST_CARD)).toBe(true);
  });
});

/* ------------------------------------------------------------------------------------------------
 * M2 — os down/ da F5: tudo dentro do MESMO bloco DO da guarda (nada roda depois de uma recusa)
 * ---------------------------------------------------------------------------------------------- */

const MARKER = "SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);";
const MARKER_F7 = MARKER.replace('f5_down_xid', 'f7_down_xid');
const downDir = new URL('api/src/database/migration/scripts/down/', root);
const f5Downs = readdirSync(downDir).filter((name) => /^20261213\d{6}_f5_.+\.sql$/u.test(name)).sort();

/** O texto sem comentários de linha (fora de literais com aspas simples e dólar não há `--` nestes arquivos). */
function withoutLineComments(sql: string): string {
  return sql.split('\n').map((line) => (/^\s*--/u.test(line) ? '' : line)).join('\n');
}

const f7Downs = readdirSync(downDir).filter((name) => /^20270101\d{6}_f7_.+\.sql$/u.test(name)).sort();

describe('M2: down/ da F5 e da F7 — guarda e mudanças no mesmo DO', () => {
  // FIX-F5-O3b (B6): sem contagem fixa (a próxima onda traz migração nova): cada migração da F5 tem o seu down/ com o mesmo nome.
  it('cada migração da F5 tem a sua reversão na pasta (up × down pelo nome)', () => {
    const ups = readdirSync(new URL('api/src/database/migration/scripts/', root)).filter((name) => /^20261213\d{6}_f5_.+\.sql$/u.test(name)).sort();
    expect(f5Downs).toEqual(ups);
    expect(f5Downs.length).toBeGreaterThanOrEqual(13);
  });

  it('cada migração da F7 tem a sua reversão na pasta (up × down pelo nome)', () => {
    const ups = readdirSync(new URL('api/src/database/migration/scripts/', root)).filter((name) => /^20270101\d{6}_f7_.+\.sql$/u.test(name)).sort();
    expect(f7Downs).toEqual(ups);
    expect(f7Downs.length).toBeGreaterThanOrEqual(32);
  });

  it.each([...f5Downs, ...f7Downs])('%s: depois do marcador, UM bloco DO e só o SET final (nenhum ALTER/DROP/UPDATE/DELETE fora dele)', (name) => {
    const sql = readFileSync(new URL(name, downDir), 'utf8');
    const marker = name.includes('_f7_') ? MARKER_F7 : MARKER;
    const at = sql.indexOf(marker);
    expect(at, 'marcador de transação').toBeGreaterThan(0);
    const rest = withoutLineComments(sql.slice(at + marker.length)).trim();
    const match = /^DO (\$[a-z0-9_]+\$)\n([\s\S]*)\n\1;\s*SET LOCAL search_path TO DEFAULT;$/u.exec(rest);
    expect(match, 'um DO só, terminado pelo SET LOCAL search_path').not.toBeNull();
    const body = match![2]!;
    expect(body).not.toMatch(/^DO \$/mu);
    // Guarda: papel primeiro (mensagem certa para quem não é migrador), depois a transação.
    const role = body.indexOf("IF CURRENT_USER <> 'dz23_migrator'");
    const transaction = body.indexOf('IF pg_catalog.txid_current_if_assigned() IS NULL');
    expect(role).toBeGreaterThan(0);
    expect(transaction).toBeGreaterThan(role);
    // Nada de mudança antes da guarda (o primeiro ALTER/DROP/UPDATE/DELETE/CREATE vem depois das duas recusas).
    const firstChange = body.search(/^\s*(?:ALTER|DROP|UPDATE|DELETE|CREATE|LOCK|COMMENT|REVOKE|GRANT)\b/mu);
    if (firstChange >= 0) expect(firstChange).toBeGreaterThan(transaction);
  });

  it('000500: DROP com IF EXISTS (como as outras reversões das ondas 2 e 3)', () => {
    const sql = readFileSync(new URL('20261213000500_f5_recebimentos.sql', downDir), 'utf8');
    expect(sql).not.toMatch(/DROP (?:TABLE|FUNCTION) (?!IF EXISTS)/u);
  });
});

/* ------------------------------------------------------------------------------------------------
 * M6 — valor do estoque na trilha da conferência só para quem pode ver custo
 * ---------------------------------------------------------------------------------------------- */

class MemoryAuditStore implements AuditTrailRepository, AuditTrailQueryRepository {
  readonly events: AuditTrailListedEvent[] = [];
  async insert(row: AuditTrailInsertRow): Promise<void> { this.add(row); }
  add(row: AuditTrailInsertRow): void {
    const id = `00000000-0000-4000-8000-${String(this.events.length + 1).padStart(12, '0')}`;
    this.events.push({ ...row, id, occurredAt: new Date('2026-12-13T12:00:00Z'), cursor: { occurredAt: '2026-12-13T12:00:00.000000Z', id } });
  }
  async listByRecord(target: AuditTrailScope, resource: string, recordId: string) {
    return this.events.filter((event) => event.tenantId === target.tenantId && event.companyId === target.companyId && event.resource === resource && event.recordId === recordId);
  }
  async list(target: AuditTrailScope) {
    return this.events.filter((event) => event.tenantId === target.tenantId && event.companyId === target.companyId);
  }
}

const TENANT = 'tenant-fixo3';
const COMPANY = 'company-fixo3';
const PRODUCT_VALUE = 'aaaaaaaa-0000-4000-8000-0000000000aa';
const PRODUCT_ZERO = 'bbbbbbbb-0000-4000-8000-0000000000bb';
const VALUE_SECRETS = ['987654', '987000', '654', '4321'];

/** Divergências de VALOR (empresa × razão e saldo zero com valor), gravadas pela conferência real. */
async function reconciliationStore(): Promise<MemoryAuditStore> {
  const snapshot: ReconciliationSnapshot = {
    company: [{ productId: PRODUCT_VALUE, qtyMilli: 2_000, valueCents: 987_654 }, { productId: PRODUCT_ZERO, qtyMilli: 0, valueCents: 4_321 }],
    units: [],
    balances: [{ locationId: 'cccccccc-0000-4000-8000-0000000000cc', businessUnitId: null, productId: PRODUCT_VALUE, lotId: null, onHandMilli: 2_000, reservedMilli: 0, blockedMilli: 0 }],
    ledgerByProduct: [{ productId: PRODUCT_VALUE, qtyMilli: 2_000, valueCents: 987_000 }, { productId: PRODUCT_ZERO, qtyMilli: 0, valueCents: 4_321 }],
    ledgerByBalance: [{ locationId: 'cccccccc-0000-4000-8000-0000000000cc', productId: PRODUCT_VALUE, lotId: null, qtyMilli: 2_000 }],
    activeReservations: [],
    openBlocks: [],
  };
  const store = new MemoryAuditStore();
  const trail = new AuditTrailService({ repository: store, nodeEnv: 'test' });
  const request: AuditRequest = { id: 'worker:conferencia-estoque', ip: undefined, authenticated: false };
  const events: LedgerAuditEvent[] = [];
  const report = await reconcileCompanyInventory({ snapshot: async () => snapshot }, async (scope, event) => {
    events.push(event);
    await trail.record(request, { ...event, scope, actorKind: 'system', actorId: 'sistema:conferencia-estoque' });
  }, { tenantId: TENANT, companyId: COMPANY });
  expect(report.divergences.map((item) => item.level).sort()).toEqual(['empresa_x_razao_valor', 'saldo_zero_com_valor']);
  return store;
}

async function auditApp(store: MemoryAuditStore, kind: 'estoquista' | 'dono') {
  const access = new InMemoryAccessRepository();
  const scopeKey = { tenantId: TENANT, companyId: COMPANY };
  const presets = access.seedPresets(scopeKey);
  const profile = kind === 'dono'
    ? presets.dono
    : access.addProfile(scopeKey, { name: 'Estoque sem custo', grants: [{ resource: 'audit', actions: ['view'], ownOnly: false }, { resource: 'inventory', actions: ['view'], ownOnly: false }] });
  const userId = `user-${kind}`;
  access.addMember(scopeKey, { userId, companyRole: kind === 'dono' ? 'owner' : 'accountant', tenantRole: kind === 'dono' ? 'owner' : 'accountant', accessProfileId: profile });
  const app = Fastify();
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.addHook('onRequest', async (request) => {
    const role = kind === 'dono' ? 'owner' : 'accountant';
    request.authenticated = true;
    request.actor = { id: userId, role, tenantId: TENANT, companyId: COMPANY, companyIds: [COMPANY] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: userId, tenantId: TENANT, companyId: COMPANY, tenantMembership: { tenantId: TENANT, actorId: userId, role, status: 'active' },
      tenantRole: role, companyRole: role, status: 'active', allowedCompanyIds: [COMPANY], roles: [role],
    } as FastifyRequest['membershipContext'];
  });
  await registerErrorHandlerPlugin(app);
  await registerAuditTrailRoutes(app, ConfigService.fromEnv(validEnv()), {
    repository: store, queryRepository: store, accessService: new AccessService(access), now: () => new Date('2026-12-14T00:00:00Z'),
    authorizeRecord: async (_request, resource, recordId) => ({ tenantId: TENANT, companyId: COMPANY, resource, id: recordId }),
  });
  await app.ready();
  fixtures.push({ close: () => app.close() });
  return app;
}

describe('M6: conferência de estoque — valor fora da trilha para quem não pode ver custo', () => {
  it('a conferência grava o valor em chaves *Cents e o resumo de divergência de VALOR sem número', async () => {
    const store = await reconciliationStore();
    for (const event of store.events) {
      expect(event.summary, event.summary).not.toMatch(/\d/u);
      expect(Object.keys(event.changes ?? {}).filter((key) => /^(found|expected|difference)$/u.test(key)), event.summary).toEqual([]);
    }
  });

  it('perfil SEM custo: lista, histórico do registro e CSV da divergência de valor sem número nenhum de valor', async () => {
    const app = await auditApp(await reconciliationStore(), 'estoquista');
    const list = await app.inject({ method: 'GET', url: '/api/audit' });
    expect(list.statusCode).toBe(200);
    const items = list.json().data.items as Array<{ restricted: boolean; changes: unknown; summary: string }>;
    expect(items).toHaveLength(2);
    expect(items.every((item) => item.restricted === false)).toBe(true);
    const history = await app.inject({ method: 'GET', url: `/api/audit/records/inventory_item_stock/${PRODUCT_VALUE}` });
    expect(history.statusCode).toBe(200);
    expect(history.json().data.items).toHaveLength(1);
    const csv = await app.inject({ method: 'GET', url: '/api/audit/export.csv' });
    expect(csv.statusCode).toBe(200);
    for (const [label, body] of [['lista', list.body], ['histórico', history.body], ['CSV', csv.body]] as const) {
      for (const secret of VALUE_SECRETS) expect(body, `${label}: ${secret}`).not.toContain(secret);
    }
    expect(csv.body).toContain('inventory.reconciliation.divergent');
  });

  it('o dono vê os valores (lista e histórico)', async () => {
    const app = await auditApp(await reconciliationStore(), 'dono');
    const list = (await app.inject({ method: 'GET', url: '/api/audit' })).body;
    for (const secret of ['987654', '987000', '4321']) expect(list, secret).toContain(secret);
    const history = (await app.inject({ method: 'GET', url: `/api/audit/records/inventory_item_stock/${PRODUCT_VALUE}` })).body;
    expect(history).toContain('987654');
  });

  it('o corte de custo reconhece a chave sem olhar caixa nem snake_case (unit_cost, value_cents, cost, Cost, TOTALCENTS)', () => {
    const changes = {
      unit_cost: [null, 10], value_cents: [null, 20], cost: [null, 30], Cost: [null, 31], TOTALCENTS: [null, 40], averageCost: [null, 50],
      quantity: [null, 3], detalhe: [null, { stock_value_cents: 60, lote: 'L-1' }],
    } as Record<string, [unknown, unknown]>;
    expect(auditChangesForCost('inventory_item_stock', changes, false)).toEqual({ quantity: [null, 3], detalhe: [null, { lote: 'L-1' }] });
    expect(auditChangesForCost('inventory_item_stock', changes, true)).toBe(changes);
  });
});

/* ------------------------------------------------------------------------------------------------
 * B4 — Vendas × estoque (B8)
 * ---------------------------------------------------------------------------------------------- */

describe('B4: porta de estoque de Vendas', () => {
  const scope = { tenantId: 'tenant-b4', companyId: 'company-b4' };
  const P = '10000000-0000-4000-8000-0000000000e1';
  const MAIN = '20000000-0000-4000-8000-0000000000e1';
  const doc = (overrides: Record<string, unknown>): SalesDocument => JSON.parse(JSON.stringify({
    id: '30000000-0000-4000-8000-0000000000e1', kind: 'venda', status: 'confirmada', origin: 'manual', number: 7, sourceDocumentId: null,
    items: [{ id: 'linha-1', itemId: P, variantId: null, quantity: '1', description: 'Caneta SINTETICO' }], ...overrides,
  }));
  function adapter() {
    const repository = new InMemoryStockLedgerRepository();
    repository.seedProduct(scope, { productId: P, name: 'Caneta SINTETICO' });
    repository.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
    return { repository, adapter: createInMemorySalesInventoryAdapter(repository, { scope, today: () => '2026-12-13' }) };
  }

  it('ORIGENS_IGNORADAS ⊆ SALES_ORIGINS (nenhuma origem que Vendas não conhece)', () => {
    for (const origin of SALES_INVENTORY_SKIPPED_ORIGINS) expect(SALES_ORIGINS as readonly string[], origin).toContain(origin);
    // Quando a E4 trouxer a origem da OS para Vendas, ela entra na lista das ignoradas (as peças já saíram na E3).
    if ((SALES_ORIGINS as readonly string[]).includes('ordem_servico')) expect([...SALES_INVENTORY_SKIPPED_ORIGINS]).toContain('ordem_servico');
  });

  // FIX-F5-O3b (B6): origem FICTÍCIA (a da OS entra em Vendas com a E4 e deixaria este teste vermelho por desenho).
  it('origem que Vendas não conhece (origem_ficticia_sintetica) é recusada pela porta sem mexer no estoque', async () => {
    const { repository, adapter: port } = adapter();
    const error = await port.onSaleConfirmed(undefined, doc({ origin: 'origem_ficticia_sintetica' })).then(() => null, (failure: unknown) => failure as { code?: string; statusCode?: number });
    expect(error).toMatchObject({ code: 'SALES_INVENTORY_ORIGIN_UNKNOWN', statusCode: 422 });
    expect(repository.movements(scope)).toHaveLength(0);
  });

  it('quantidade zero ou negativa: mensagem de quantidade maior que zero (não "mais de 3 casas")', async () => {
    const { adapter: port } = adapter();
    for (const quantity of ['0', '-1']) {
      const error = await port.onSaleConfirmed(undefined, doc({ items: [{ id: 'linha-1', itemId: P, variantId: null, quantity, description: 'Caneta SINTETICO' }] }))
        .then(() => null, (failure: unknown) => failure as { code?: string; message?: string });
      expect(error?.message, quantity).toMatch(/maior que zero/u);
      expect(error?.message, quantity).not.toMatch(/casas decimais/u);
    }
  });

  it('o comentário do cancelamento diz o que a chamada de liberar faz (a reserva do PEDIDO não é da venda)', () => {
    const text = src('inventory/sales-inventory.adapter.ts');
    expect(text).toMatch(/reserva do PEDIDO não é tocada no cancelamento da venda/u);
  });

  it('app.ts e o worker não usam mais cast para a requisição sintética da trilha', () => {
    const app = src('app.ts');
    expect(app).not.toMatch(/salesInventoryRequest = \{[^}]*\} as unknown as FastifyRequest/u);
    expect(src('scheduler/operations-worker.runtime.ts')).not.toContain('Object.assign(Object.create(null)');
  });
});

/* ------------------------------------------------------------------------------------------------
 * B6 — worker: rodada sem sobreposição
 * ---------------------------------------------------------------------------------------------- */

describe('B6: laço do worker de operações', () => {
  it('a rodada do intervalo não começa enquanto a anterior roda (pula e avisa)', async () => {
    let release: () => void = () => undefined;
    let calls = 0;
    const tick = nonOverlappingTick(async () => {
      calls += 1;
      await new Promise<void>((resolve) => { release = resolve; });
      return true;
    });
    const first = tick();
    expect(await tick()).toBe('em_andamento');
    release();
    expect(await first).toBe(true);
    const third = tick();
    release();
    expect(await third).toBe(true);
    expect(calls).toBe(2);
  });

  it('operations.main.ts usa a guarda no setInterval', () => {
    expect(src('scheduler/operations.main.ts')).toMatch(/nonOverlappingTick\(/u);
  });
});

/* ------------------------------------------------------------------------------------------------
 * B5 / B7 / B8 — banco, mensagens e higiene
 * ---------------------------------------------------------------------------------------------- */

/* ------------------------------------------------------------------------------------------------
 * B1 — recebimento de compra
 * ---------------------------------------------------------------------------------------------- */

describe('B1: recebimento de compra', () => {
  it('soma dos itens acima do teto de centavos → 422 PURCHASE_RECEIPT_INVALID em português (nunca 500 do banco)', async () => {
    const f = receiptFixture();
    const keeper = f.ctx('estoquista-1', STOCKKEEPER);
    const { receipt } = await f.receipts.start(keeper, { purchaseOrderId: null, supplierPartyId: PURCHASE.supplierA, locationId: PURCHASE.location }, newKey('teto'));
    const line = { orderLineId: null, productId: PURCHASE.productA, qtyMilli: 1_000, purchaseUnit: 'UN', conversionFactor4: 10_000, unitPriceCents: 99_999_999_999_999,
      discountCents: 0, ipiCents: 0, icmsStCents: 0 };
    const error = await f.receipts.setLines(keeper, receipt.id, [line, { ...line, productId: PURCHASE.productB }], 1)
      .then(() => null, (failure: unknown) => failure as { code?: string; statusCode?: number; message?: string });
    expect(error).toMatchObject({ code: 'PURCHASE_RECEIPT_INVALID', statusCode: 422 });
    expect(error!.message).toMatch(/limite/u);
  });

  it('aceitar divergência sem purchases.approve → 403 logo depois de carregar (antes da prévia velha e do estado)', async () => {
    const f = receiptFixture();
    const keeper = f.ctx('estoquista-1', STOCKKEEPER);
    const { receipt } = await f.receipts.start(keeper, { purchaseOrderId: null, supplierPartyId: PURCHASE.supplierA, locationId: PURCHASE.location }, newKey('aceite'));
    const conferred = await f.receipts.setLines(keeper, receipt.id, [{ orderLineId: null, productId: PURCHASE.productA, qtyMilli: 1_000, purchaseUnit: 'UN',
      conversionFactor4: 10_000, unitPriceCents: 100, discountCents: 0, ipiCents: 0, icmsStCents: 0 }], 1);
    const divergence = conferred.divergences.find((item) => item.blocking)!;
    const error = await f.receipts.confirm(keeper, receipt.id, { previewHash: '0'.repeat(64), idempotencyKey: newKey('confirma'), acceptedDivergenceIds: [divergence.id] })
      .then(() => null, (failure: unknown) => failure as { code?: string; statusCode?: number });
    expect(error).toMatchObject({ statusCode: 403, code: 'ACCESS_ACTION_DENIED' });
  });

  it('repositórios do recebimento e do pedido: falha vira erro de domínio em português (nunca Error cru)', async () => {
    const f = receiptFixture();
    const keeper = f.ctx('estoquista-1', STOCKKEEPER);
    const { receipt } = await f.receipts.start(keeper, { purchaseOrderId: null, supplierPartyId: PURCHASE.supplierA, locationId: PURCHASE.location }, newKey('cru'));
    const posted = await f.backend.receipts.markLinesPosted(undefined, PURCHASE_SCOPE, receipt.id, [{ lineId: '99999999-9999-4999-8999-999999999999', movementId: 'x', lotId: null }], 'teste')
      .then(() => null, (failure: unknown) => failure as { code?: string; statusCode?: number; message?: string; name?: string });
    expect(posted).toMatchObject({ name: 'PurchaseReceiptError', statusCode: 409 });
    expect(posted!.message).not.toMatch(/^PURCHASE_/u);
    const received = await f.backend.purchases.orders.addReceivedQty(undefined, PURCHASE_SCOPE, '99999999-9999-4999-8999-999999999999', [{ lineId: 'x', qtyMilli: 1 }], 'teste')
      .then(() => null, (failure: unknown) => failure as { code?: string; statusCode?: number; message?: string; name?: string });
    // FIX-F5-O3b (B8): pedido inexistente é 404 igual ao inexistente (antes 409 de "corrida").
    expect(received).toMatchObject({ name: 'PurchaseError', code: 'PURCHASE_ORDER_NOT_FOUND', statusCode: 404 });
    expect(received!.message).not.toMatch(/^PURCHASE_/u);
    for (const file of ['purchases/receipts/receipt.repository.ts', 'purchases/orders/order.repository.ts', 'purchases/orders/in-memory-order.repository.ts']) {
      expect(src(file), file).not.toMatch(/throw new Error\('PURCHASE_(?:RECEIPT_LINE_NOT_FOUND|ORDER_LINE_NOT_FOUND|ORDER_NOT_RECEIVABLE|RECEIPT_NOT_POSTED|RECEIPT_NOT_EDITABLE)/u);
    }
  });

  it('custo do confirm: quem não pode ver custo recebe os movimentos sem valor (R-F5-08)', () => {
    const movement = { lineId: 'l1', movementId: 'm1', productId: 'p1', lotId: null, qtyMilli: 1_000, valueCents: 500, companyQtyMilli: 2_000, companyValueCents: 900, averageUnitCost: '4.5000' };
    expect(shapeConfirmedMovements([movement], false)).toEqual([{ lineId: 'l1', movementId: 'm1', productId: 'p1', lotId: null, qtyMilli: 1_000, companyQtyMilli: 2_000 }]);
    expect(shapeConfirmedMovements([movement], true)).toEqual([movement]);
    expect(src('purchases/receipts/receipt.service.ts')).toMatch(/shapeConfirmedMovements\(/u);
  });
});

/* ------------------------------------------------------------------------------------------------
 * B3 — reservas
 * ---------------------------------------------------------------------------------------------- */

describe('B3: reservas e repositórios do estoque', () => {
  const holdScope = { tenantId: 'tenant-b3', companyId: 'company-b3' };
  const P = '10000000-0000-4000-8000-0000000000f1';
  const MAIN = '20000000-0000-4000-8000-0000000000f1';
  function holds() {
    const repository = new InMemoryInventoryHoldRepository();
    repository.seedProduct(holdScope, { productId: P, name: 'Caneta SINTETICO' });
    repository.seedLocation(holdScope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
    repository.seedOnHand(holdScope, { locationId: MAIN, productId: P, lotId: null }, 10_000);
    return { repository, service: new InventoryReservationService<unknown>(repository, { now: () => new Date('2026-12-13T12:00:00Z') }) };
  }

  it('o dono da reserva é gravado APARADO (espaço em volta não cria outro dono)', async () => {
    const { repository, service } = holds();
    const first = await repository.transaction((tx) => service.reserve(tx, holdScope, 'ator-b3', {
      owner: { kind: 'venda', id: '  pedido-1  ', lineId: ' 1 ' }, productId: P, locationId: MAIN, lotId: null, qtyMilli: 1_000, expiresAt: null,
    }));
    const again = await repository.transaction((tx) => service.reserve(tx, holdScope, 'ator-b3', {
      owner: { kind: 'venda', id: 'pedido-1', lineId: '1' }, productId: P, locationId: MAIN, lotId: null, qtyMilli: 1_000, expiresAt: null,
    }));
    expect(again).toEqual({ reservationId: first.reservationId, replayed: true });
    expect(repository.reservationRows(holdScope).map((row) => [row.ownerId, row.ownerLineId])).toEqual([['pedido-1', '1']]);
  });

  it('findManual traduz o erro do repositório (como as outras leituras)', async () => {
    const { repository, service } = holds();
    vi.spyOn(repository, 'findLatestOwnerReservation').mockRejectedValue(Object.assign(new Error('impasse SINTETICO'), { code: '40P01' }));
    const translate = vi.spyOn(repository, 'translateError');
    await expect(repository.transaction((tx) => service.findManual(tx, holdScope, { kind: 'manual', id: 'manual-1', lineId: '1' }))).rejects.toBeDefined();
    expect(translate).toHaveBeenCalled();
  });

  it('nada de `::text IN (` nos repositórios de reservas, transferências e lotes; ON CONFLICT com alvo explícito', () => {
    for (const file of ['inventory/reservations/reservation.repository.ts', 'inventory/transfers/transfer.repository.ts', 'inventory/lots/lot.repository.ts']) {
      expect(src(file), file).not.toMatch(/::text IN \(/u);
    }
    expect(src('inventory/lots/lot.repository.ts')).not.toMatch(/ON CONFLICT DO NOTHING/u);
  });
});

describe('B5: CHECK de idempotência do bloqueio exige chave E hash juntos', () => {
  it('chave sem hash (ou hash sem chave) não passa no CHECK', () => {
    const up = src('database/migration/scripts/20261213000550_f5_transferencias.sql');
    const check = up.slice(up.indexOf('ADD CONSTRAINT inventory_blocks_idempotency_check'), up.indexOf('COMMENT ON COLUMN public.inventory_blocks.idempotency_key'));
    expect(check).toMatch(/idempotency_key IS NOT NULL\) AND \(request_sha256 IS NOT NULL/u);
  });
});

describe('B7: rateio do PDV antigo — a mensagem diz a tolerância de 1 centavo', () => {
  it('soma diferente do total: a mensagem fala de R$ 0,01 (a regra publicada não mudou)', async () => {
    const sale = { tenantId: '11111111-1111-4111-8111-111111111111', companyId: '22222222-2222-4222-8222-222222222222', saleId: '33333333-3333-4333-8333-333333333333', actorId: 'user-caixa' };
    const db = { execute: vi.fn().mockResolvedValue({ rows: [] }) } as unknown as DatabaseTransaction;
    const error = await new PosFinanceLedgerService().recordSale({ ...sale, db, effectKey: 'sale:fixo3:b7', total: 10, payments: [{ method: 'dinheiro', amount: 9.97 }] })
      .then(() => null, (failure: unknown) => failure as { code: string; message: string });
    expect(error).toMatchObject({ code: 'POS_FINANCE_ALLOCATION_MISMATCH' });
    expect(error!.message).toContain('R$ 0,01');
    expect(error!.message).not.toMatch(/tem de ser igual/u);
  });
});

describe('B8: higiene', () => {
  it('LINKED_RESOURCE_NAMES sem a entrada morta de service_orders (o texto da OS é próprio)', () => {
    const text = src('privacy/subject-requests/subject-requests.service.ts');
    const map = text.slice(text.indexOf('LINKED_RESOURCE_NAMES'), text.indexOf('};', text.indexOf('LINKED_RESOURCE_NAMES')));
    expect(map).not.toContain('service_orders');
  });

  it('ADR-0007 sem "\\n" literal no texto', () => {
    expect(readFileSync(new URL('../docs/adr/ADR-0007-estoque-e-custo.md', root), 'utf8')).not.toContain('\\n');
  });

  it('JSDoc de audit-access.ts: contentVisibility e costVisibility descritos no lugar certo', () => {
    const text = src('audit-trail/audit-access.ts');
    const cost = text.indexOf('async costVisibility');
    const content = text.indexOf('async contentVisibility');
    const docBefore = (at: number) => text.slice(text.lastIndexOf('/**', at), at);
    expect(docBefore(cost)).toMatch(/custo/iu);
    expect(docBefore(content)).toMatch(/conteúdo/iu);
    expect(docBefore(content)).not.toMatch(/custo do estoque/iu);
  });

  it('mensagem 400 do recebimento não fala em "Pedido inválido" (soa como pedido de compra)', () => {
    expect(src('plugins/purchases-receipts.ts')).not.toMatch(/'Pedido inválido/u);
  });
});
