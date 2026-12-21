import { describe, expect, it, vi } from 'vitest';

import {
  INVENTORY_RECONCILIATION_JOB, InMemoryInventoryReconciliationSource, PostgresInventoryReconciliationSource, InMemoryStockLedgerRepository, InventoryReconciliationDivergentError, StockLedgerService,
  createInventoryReconciliationJob, findDivergences, runInventoryReconciliation,
} from '../api/src/inventory/ledger/index.js';
import { reconciliationAuditEvent } from '../api/src/inventory/ledger/stock-reconciliation.job.js';
import { isFinanceJobDegraded } from '../api/src/scheduler/finance-job-degraded.js';

import type { DatabaseService } from '../api/src/database/index.js';
import type { ReconciliationDivergence } from '../api/src/inventory/ledger/stock-reconciliation.job.js';
import type { FinanceJobContext } from '../api/src/scheduler/finance-worker.runtime.js';

/*
 * F5-B2 (ADR-0007 §2.12): rotina `conferencia-estoque` — as 7 igualdades num retrato por empresa, sem corrigir nada;
 * divergência grava a trilha e degrada a saúde (FinanceJobDegradedError, sem laço apertado); erro isolado por empresa.
 * O retrato REPEATABLE READ READ ONLY no Postgres está em f5-razao-concorrencia.integration.test.ts.
 */
const scope = { tenantId: 'tenant-b2', companyId: 'empresa-b2' };
const P = '10000000-0000-4000-8000-000000000001';
const MAIN = '20000000-0000-4000-8000-000000000001';
const STORE = '20000000-0000-4000-8000-000000000002';
const UNIT = '30000000-0000-4000-8000-000000000001';

function setup() {
  const repository = new InMemoryStockLedgerRepository();
  repository.seedProduct(scope, { productId: P, name: 'Caneta azul' });
  repository.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
  repository.seedLocation(scope, { id: STORE, code: 'UN-LOJA1', businessUnitId: UNIT, isDefaultForSales: true });
  const service = new StockLedgerService(repository, { today: () => '2026-12-13' });
  const audit = vi.fn(async () => undefined);
  const source = new InMemoryInventoryReconciliationSource(repository);
  const job = createInventoryReconciliationJob(async () => ({ source, audit }));
  const ctx = { scope: { ...scope }, now: new Date('2026-12-13T12:00:00Z'), today: '2026-12-13', timeZone: 'America/Sao_Paulo' } as Pick<FinanceJobContext, 'scope' | 'now' | 'today' | 'timeZone'>;
  const run = () => job.run(ctx as FinanceJobContext);
  return { repository, service, audit, source, job, run };
}

const entry = (locationId: string, qtyMilli: number, valueCents: number, effectKey: string) => ({
  kind: 'purchase_receipt' as const, productId: P, locationId, lotId: null, qtyMilli, valueCents, origin: { kind: 'teste', id: effectKey }, effectKey, reason: 'Compra',
});

describe('conferencia-estoque', () => {
  it('sem divergência não degrada (e não grava trilha)', async () => {
    const s = setup();
    await s.repository.transaction((tx) => s.service.post(tx, scope, 'ator', [entry(STORE, 4_000, 4_000, 'e1'), entry(MAIN, 1_000, 100, 'e2')]));
    await expect(s.run()).resolves.toEqual({ processed: 1, failed: 0 });
    expect(s.audit).not.toHaveBeenCalled();
    expect(s.job.name).toBe(INVENTORY_RECONCILIATION_JOB);
  });

  it('produto só no Depósito principal confere com a empresa', async () => {
    const s = setup();
    await s.repository.transaction((tx) => s.service.post(tx, scope, 'ator', [entry(MAIN, 2_500, 777, 'so-principal')]));
    expect(findDivergences(await s.source.snapshot(scope))).toEqual([]);
  });

  it('divergência grava a trilha e lança FinanceJobDegradedError (saúde degrada sem laço apertado)', async () => {
    const s = setup();
    await s.repository.transaction((tx) => s.service.post(tx, scope, 'ator', [entry(STORE, 4_000, 4_000, 'e1')]));
    s.repository.tamperCompanyStock(scope, P, 5_000);
    const error = await s.run().then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(InventoryReconciliationDivergentError);
    expect(isFinanceJobDegraded(error)).toBe(true);
    expect(error).toMatchObject({ code: 'INVENTORY_RECONCILIATION_DIVERGENT' });
    expect((error as InventoryReconciliationDivergentError).divergences.map((divergence) => divergence.level)).toEqual(['empresa_x_depositos', 'empresa_x_razao_quantidade']);
    expect(s.audit).toHaveBeenCalledWith(scope, expect.objectContaining({
      action: 'inventory.reconciliation.divergent', recordId: P, after: expect.objectContaining({ level: 'empresa_x_depositos', difference: '1.000' }),
    }));
    // Não corrige nada.
    expect(s.repository.companyRow(scope, P)).toMatchObject({ qtyMilli: 5_000 });
  });

  it('movimento legado depois da abertura aparece como divergência', async () => {
    const s = setup();
    await s.repository.transaction((tx) => s.service.post(tx, scope, 'ator', [entry(MAIN, 3_000, 3_000, 'abertura')]));
    s.repository.seedLegacyMovement(scope, { productId: P, kind: 'pos_sale', qtyMilli: -1_000, effectKey: 'pdv-antigo' });
    const levels = findDivergences(await s.source.snapshot(scope)).map((divergence) => [divergence.level, divergence.difference]);
    expect(levels).toEqual([['empresa_x_depositos', '-1.000'], ['empresa_x_razao_quantidade', '-1.000']]);
  });

  it('confere unidade, depósito × razão, saldo zero com valor, reservado e bloqueado', () => {
    const divergences = findDivergences({
      company: [{ productId: P, qtyMilli: 0, valueCents: 5 }],
      units: [{ businessUnitId: UNIT, productId: P, qtyMilli: 2_000 }],
      balances: [{ locationId: STORE, businessUnitId: UNIT, productId: P, lotId: null, onHandMilli: 0, reservedMilli: 1_000, blockedMilli: 0 }],
      ledgerByProduct: [{ productId: P, qtyMilli: 0, valueCents: 5 }],
      ledgerByBalance: [{ locationId: STORE, productId: P, lotId: null, qtyMilli: 0 }],
      activeReservations: [],
      openBlocks: [{ locationId: STORE, productId: P, lotId: null, qtyMilli: 3 }],
    });
    expect(divergences.map((divergence) => divergence.level)).toEqual(['saldo_zero_com_valor', 'unidade_x_depositos', 'reservado_x_reservas', 'bloqueado_x_bloqueios']);
  });

  it('o retrato do Postgres é UMA transação REPEATABLE READ READ ONLY no escopo da empresa (só leitura)', async () => {
    const statements: string[] = [];
    let config: unknown;
    const tx = { execute: vi.fn(async (query: { queryChunks?: unknown[] }) => {
      statements.push(JSON.stringify(query.queryChunks ?? []));
      return { rows: [] };
    }) };
    const database = { getClient: () => ({ transaction: async (work: (client: typeof tx) => Promise<unknown>, options: unknown) => { config = options; return work(tx); } }) };
    const snapshot = await new PostgresInventoryReconciliationSource(database as unknown as Pick<DatabaseService, 'getClient'>).snapshot(scope);
    expect(config).toEqual({ isolationLevel: 'repeatable read', accessMode: 'read only' });
    expect(statements[0]).toContain('dz23.tenant_id');
    expect(statements.join('\n')).not.toMatch(/INSERT|UPDATE|DELETE/u);
    expect(snapshot).toEqual({ company: [], units: [], balances: [], ledgerByProduct: [], ledgerByBalance: [], activeReservations: [], openBlocks: [] });
  });

  it('FIX-O16A (T-O15-01): a trilha dos níveis de QUANTIDADE não leva número no resumo; `after` guarda found/expected/difference', () => {
    const where = { productId: P, locationId: MAIN, lotId: null };
    const quantity = [
      { level: 'empresa_x_depositos', productId: P, found: '37.000', expected: '36.000', difference: '1.000' },
      { level: 'unidade_x_depositos', productId: P, businessUnitId: UNIT, found: '2.000', expected: '0.000', difference: '2.000' },
      { level: 'empresa_x_razao_quantidade', productId: P, found: '5.000', expected: '4.000', difference: '1.000' },
      { level: 'deposito_x_razao', ...where, found: '37.000', expected: '0.000', difference: '37.000' },
      { level: 'reservado_x_reservas', ...where, found: '1.000', expected: '0.000', difference: '1.000' },
      { level: 'bloqueado_x_bloqueios', ...where, found: '0.000', expected: '0.003', difference: '-0.003' },
    ] satisfies ReconciliationDivergence[];
    for (const divergence of quantity) {
      const event = reconciliationAuditEvent(divergence);
      expect(event.summary, divergence.level).toBe(`Conferência do estoque: ${divergence.level} — a quantidade não bate. Nada foi corrigido.`);
      expect(event.summary, divergence.level).not.toMatch(/\d|diverge em/u);
      expect(event).toMatchObject({ action: 'inventory.reconciliation.divergent', resource: 'inventory_item_stock', recordId: P });
      // Dono e quem aprova inventário continuam vendo os números no campo estruturado.
      expect(event.after, divergence.level).toEqual({ ...divergence });
    }
    // Nível de VALOR: como já era (sem número no resumo; centavos em chaves `*Cents`).
    const value = reconciliationAuditEvent({ level: 'empresa_x_razao_valor', productId: P, found: '500', expected: '400', difference: '100' });
    expect(value.summary).toBe('Conferência do estoque: empresa_x_razao_valor — o valor do estoque não bate com o razão. Nada foi corrigido.');
    expect(value.after).toEqual({ level: 'empresa_x_razao_valor', productId: P, foundCents: '500', expectedCents: '400', differenceCents: '100' });
  });

  it('FIX-O19A (T-O18-04): no máximo UM evento de valor por produto e por rodada; o relatório e o erro seguem com todos os níveis', async () => {
    const Q = '10000000-0000-4000-8000-000000000002';
    const R = '10000000-0000-4000-8000-000000000003';
    // P: quantidade 0, valor 1.250, razão 0 (dois níveis de valor). Q: quantidade 5, valor 900, razão 800 (um). R: quantidade 0,
    // valor 300, razão 300 (só saldo zero com valor: um, como já era).
    const snapshot = {
      company: [{ productId: P, qtyMilli: 0, valueCents: 1_250 }, { productId: Q, qtyMilli: 5_000, valueCents: 900 }, { productId: R, qtyMilli: 0, valueCents: 300 }],
      units: [],
      balances: [{ locationId: MAIN, businessUnitId: null, productId: Q, lotId: null, onHandMilli: 5_000, reservedMilli: 0, blockedMilli: 0 }],
      ledgerByProduct: [{ productId: P, qtyMilli: 0, valueCents: 0 }, { productId: Q, qtyMilli: 5_000, valueCents: 800 }, { productId: R, qtyMilli: 0, valueCents: 300 }],
      ledgerByBalance: [{ locationId: MAIN, productId: Q, lotId: null, qtyMilli: 5_000 }],
      activeReservations: [],
      openBlocks: [],
    };
    const audit = vi.fn(async () => undefined);
    const job = createInventoryReconciliationJob(async () => ({ source: { snapshot: async () => snapshot }, audit }));
    const ctx = { scope: { ...scope }, now: new Date('2026-12-13T12:00:00Z'), today: '2026-12-13', timeZone: 'America/Sao_Paulo' } as Pick<FinanceJobContext, 'scope' | 'now' | 'today' | 'timeZone'>;
    const error = await job.run(ctx as FinanceJobContext).then(() => null, (caught: unknown) => caught);
    expect((error as InventoryReconciliationDivergentError).divergences.map((item) => [item.productId, item.level])).toEqual([
      [P, 'empresa_x_razao_valor'], [P, 'saldo_zero_com_valor'], [Q, 'empresa_x_razao_valor'], [R, 'saldo_zero_com_valor'],
    ]);
    const recorded = (audit.mock.calls as unknown as Array<[unknown, { recordId: string; summary: string; after: Record<string, unknown> }]>).map(([, event]) => event);
    expect(recorded.map((event) => event.recordId)).toEqual([P, Q, R]);
    // P: um evento só, com os dois níveis e os valores de cada um (para o dono e o aprovador).
    expect(recorded[0]).toMatchObject({
      action: 'inventory.reconciliation.divergent', resource: 'inventory_item_stock',
      summary: 'Conferência do estoque: empresa_x_razao_valor e saldo_zero_com_valor — o valor do estoque não bate com o razão. Nada foi corrigido.',
    });
    expect(recorded[0]!.after).toEqual({
      level: 'empresa_x_razao_valor', productId: P, foundCents: '1250', expectedCents: '0', differenceCents: '1250',
      valueLevels: ['empresa_x_razao_valor', 'saldo_zero_com_valor'],
      valueByLevel: [
        { level: 'empresa_x_razao_valor', foundCents: '1250', expectedCents: '0', differenceCents: '1250' },
        { level: 'saldo_zero_com_valor', foundCents: '1250', expectedCents: '0', differenceCents: '1250' },
      ],
    });
    // Q e R: o evento de um nível, como já era.
    expect(recorded[1]).toEqual(reconciliationAuditEvent({ level: 'empresa_x_razao_valor', productId: Q, found: '900', expected: '800', difference: '100' }));
    expect(recorded[2]).toEqual(reconciliationAuditEvent({ level: 'saldo_zero_com_valor', productId: R, found: '300', expected: '0', difference: '300' }));
  });

  it('erro isolado por empresa: a que falha não impede as outras', async () => {
    const s = setup();
    await s.repository.transaction((tx) => s.service.post(tx, scope, 'ator', [entry(MAIN, 1_000, 10, 'ok')]));
    const broken = { tenantId: 'tenant-b2', companyId: 'quebrada' };
    const source = {
      snapshot: async (target: typeof scope) => {
        if (target.companyId === 'quebrada') throw Object.assign(new Error('banco fora'), { code: 'ECONNRESET' });
        return s.source.snapshot(target);
      },
    };
    const reports = await runInventoryReconciliation(source, s.audit, [broken, scope]);
    expect(reports).toEqual([{ scope: broken, error: 'ECONNRESET' }, { scope, divergences: [] }]);
  });
});
