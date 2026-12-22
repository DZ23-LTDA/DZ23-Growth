/**
 * F5-B2 (ADR-0007 §2.12): rotina `conferencia-estoque`. Por empresa, num ÚNICO retrato (transação REPEATABLE READ READ
 * ONLY — não acusa divergência de movimento concorrente), confere as 7 igualdades e NÃO corrige nada:
 *   1. empresa (`inventory_item_stock.stock`) = Σ em mãos de TODOS os depósitos × lotes (com e sem unidade — o Depósito
 *      principal entra aqui);
 *   2. cada unidade (`inventory_stock_balances.stock`) = Σ em mãos dos depósitos daquela unidade;
 *   3. empresa = Σ quantidade dos movimentos do caminho novo (`location_id IS NOT NULL`, da abertura em diante);
 *   4. `stock_value_cents` = Σ `value_cents` desses movimentos (valor só existe na empresa);
 *   5. cada depósito × lote = Σ quantidade dos seus movimentos;
 *   6. saldo zero ⇒ valor zero;
 *   7. reservado = Σ reservas `ativa`; bloqueado = Σ bloqueios não liberados.
 * Movimento legado gravado DEPOIS da abertura muda a empresa sem depósito e APARECE como divergência (é o certo).
 *
 * Divergência → trilha `inventory.reconciliation.divergent` (produto, nível, diferença; no máximo UM evento de valor por produto
 * e por rodada, FIX-O19A) e `FinanceJobDegradedError`
 * (`INVENTORY_RECONCILIATION_DIVERGENT`): a saúde degrada, o worker mantém a marca de frequência (sem laço apertado).
 * Erro isolado por empresa: o worker roda uma empresa por vez (`FinanceJobContext.scope`); `runInventoryReconciliation`
 * (função e rota interna de teste, até a B3 ligar no worker de operações) também isola: uma empresa que falha não para as
 * outras. A B3 cria `scheduler/operations-jobs.ts` e liga `createInventoryReconciliationJob`.
 */
import { sql } from 'drizzle-orm';

import { numericToQtyMilli, quantityToDecimalString } from '../../../../shared/src/quantity.js';
import { FinanceJobDegradedError } from '../../scheduler/finance-job-degraded.js';

import type { DatabaseTransaction } from '../../database/connection/client.js';
import type { DatabaseService } from '../../database/index.js';
import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { InventoryScope, LedgerAuditEvent } from './stock-ledger.types.js';

export const INVENTORY_RECONCILIATION_JOB = 'conferencia-estoque';
export const INVENTORY_RECONCILIATION_EVERY_MS = 60 * 60_000;

export type ReconciliationLevel =
  | 'empresa_x_depositos'
  | 'unidade_x_depositos'
  | 'empresa_x_razao_quantidade'
  | 'empresa_x_razao_valor'
  | 'deposito_x_razao'
  | 'saldo_zero_com_valor'
  | 'reservado_x_reservas'
  | 'bloqueado_x_bloqueios';

export interface ReconciliationDivergence {
  level: ReconciliationLevel;
  productId: string;
  businessUnitId?: string | null;
  locationId?: string | null;
  lotId?: string | null;
  /** O que a projeção mostra. Quantidade em texto `numeric(15,3)`; valor em centavos (texto). */
  found: string;
  /** O que o razão (ou a soma) diz. */
  expected: string;
  /** found − expected (mesma unidade). */
  difference: string;
}

type Qty = { qtyMilli: number };
export interface ReconciliationSnapshot {
  company: Array<{ productId: string; qtyMilli: number; valueCents: number }>;
  units: Array<{ businessUnitId: string; productId: string; qtyMilli: number }>;
  balances: Array<{ locationId: string; businessUnitId: string | null; productId: string; lotId: string | null; onHandMilli: number; reservedMilli: number; blockedMilli: number }>;
  /** Σ do caminho novo por produto. */
  ledgerByProduct: Array<{ productId: string; qtyMilli: number; valueCents: number }>;
  /** Σ do caminho novo por depósito × lote. */
  ledgerByBalance: Array<{ locationId: string; productId: string; lotId: string | null } & Qty>;
  activeReservations: Array<{ locationId: string; productId: string; lotId: string | null } & Qty>;
  openBlocks: Array<{ locationId: string; productId: string; lotId: string | null } & Qty>;
}

const qtyText = (value: number) => quantityToDecimalString(value);
const balanceKey = (row: { locationId: string; productId: string; lotId: string | null }) => `${row.locationId}|${row.productId}|${row.lotId ?? ''}`;

/** As 7 conferências sobre um retrato (função pura, a mesma no Postgres e em memória). Ordem determinística. */
export function findDivergences(snapshot: ReconciliationSnapshot): ReconciliationDivergence[] {
  const divergences: ReconciliationDivergence[] = [];
  const company = new Map(snapshot.company.map((row) => [row.productId, row]));
  const ledger = new Map(snapshot.ledgerByProduct.map((row) => [row.productId, row]));
  const onHandByProduct = new Map<string, number>();
  const onHandByUnit = new Map<string, number>();
  for (const row of snapshot.balances) {
    onHandByProduct.set(row.productId, (onHandByProduct.get(row.productId) ?? 0) + row.onHandMilli);
    if (row.businessUnitId) onHandByUnit.set(`${row.businessUnitId}|${row.productId}`, (onHandByUnit.get(`${row.businessUnitId}|${row.productId}`) ?? 0) + row.onHandMilli);
  }
  const products = [...new Set([...company.keys(), ...onHandByProduct.keys(), ...ledger.keys()])].sort();
  for (const productId of products) {
    const stock = company.get(productId)?.qtyMilli ?? 0;
    const value = company.get(productId)?.valueCents ?? 0;
    const locations = onHandByProduct.get(productId) ?? 0;
    const ledgerQty = ledger.get(productId)?.qtyMilli ?? 0;
    const ledgerValue = ledger.get(productId)?.valueCents ?? 0;
    if (stock !== locations) divergences.push({ level: 'empresa_x_depositos', productId, found: qtyText(stock), expected: qtyText(locations), difference: qtyText(stock - locations) });
    if (stock !== ledgerQty) divergences.push({ level: 'empresa_x_razao_quantidade', productId, found: qtyText(stock), expected: qtyText(ledgerQty), difference: qtyText(stock - ledgerQty) });
    if (value !== ledgerValue) divergences.push({ level: 'empresa_x_razao_valor', productId, found: String(value), expected: String(ledgerValue), difference: String(value - ledgerValue) });
    if (stock === 0 && value !== 0) divergences.push({ level: 'saldo_zero_com_valor', productId, found: String(value), expected: '0', difference: String(value) });
  }
  const unitKeys = [...new Set([...snapshot.units.map((row) => `${row.businessUnitId}|${row.productId}`), ...onHandByUnit.keys()])].sort();
  const units = new Map(snapshot.units.map((row) => [`${row.businessUnitId}|${row.productId}`, row.qtyMilli]));
  for (const key of unitKeys) {
    const [businessUnitId, productId] = key.split('|') as [string, string];
    const found = units.get(key) ?? 0;
    const expected = onHandByUnit.get(key) ?? 0;
    if (found !== expected) divergences.push({ level: 'unidade_x_depositos', productId, businessUnitId, found: qtyText(found), expected: qtyText(expected), difference: qtyText(found - expected) });
  }
  const balances = new Map(snapshot.balances.map((row) => [balanceKey(row), row]));
  const sums = (rows: ReconciliationSnapshot['ledgerByBalance']) => new Map(rows.map((row) => [balanceKey(row), row.qtyMilli]));
  const ledgerByBalance = sums(snapshot.ledgerByBalance);
  const reservations = sums(snapshot.activeReservations);
  const blocks = sums(snapshot.openBlocks);
  const balanceKeys = [...new Set([...balances.keys(), ...ledgerByBalance.keys(), ...reservations.keys(), ...blocks.keys()])].sort();
  for (const key of balanceKeys) {
    const [locationId, productId, lot] = key.split('|') as [string, string, string];
    const lotId = lot === '' ? null : lot;
    const row = balances.get(key);
    const where = { productId, locationId, lotId };
    const onHand = row?.onHandMilli ?? 0;
    const fromLedger = ledgerByBalance.get(key) ?? 0;
    if (onHand !== fromLedger) divergences.push({ level: 'deposito_x_razao', ...where, found: qtyText(onHand), expected: qtyText(fromLedger), difference: qtyText(onHand - fromLedger) });
    const reserved = row?.reservedMilli ?? 0;
    const reservedSum = reservations.get(key) ?? 0;
    if (reserved !== reservedSum) divergences.push({ level: 'reservado_x_reservas', ...where, found: qtyText(reserved), expected: qtyText(reservedSum), difference: qtyText(reserved - reservedSum) });
    const blocked = row?.blockedMilli ?? 0;
    const blockedSum = blocks.get(key) ?? 0;
    if (blocked !== blockedSum) divergences.push({ level: 'bloqueado_x_bloqueios', ...where, found: qtyText(blocked), expected: qtyText(blockedSum), difference: qtyText(blocked - blockedSum) });
  }
  return divergences;
}

/** De onde vem o retrato (Postgres: `PostgresInventoryReconciliationSource`; testes: memória). */
export interface InventoryReconciliationSource {
  /** Lê o retrato da empresa numa ÚNICA transação REPEATABLE READ READ ONLY (Postgres) e devolve. */
  snapshot(scope: InventoryScope): Promise<ReconciliationSnapshot>;
}

const rows = (result: { rows: unknown[] }) => result.rows as Array<Record<string, unknown>>;
const milli = (value: unknown) => numericToQtyMilli(String(value ?? '0'));
const centsOf = (value: unknown) => {
  const number = Number(String(value ?? '0'));
  if (!Number.isSafeInteger(number)) throw new Error('INVENTORY_RECONCILIATION_VALUE_UNSAFE');
  return number;
};
const nullable = (value: unknown) => (value === null || value === undefined ? null : String(value));

/**
 * Retrato no Postgres: uma transação `REPEATABLE READ READ ONLY` por empresa (todas as somas no MESMO instante), no escopo
 * da empresa (RLS do dz23_app). Só lê; nunca corrige.
 */
export class PostgresInventoryReconciliationSource implements InventoryReconciliationSource {
  constructor(private readonly database: Pick<DatabaseService, 'getClient'>) {}

  async snapshot(scope: InventoryScope): Promise<ReconciliationSnapshot> {
    return this.database.getClient().transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('dz23.tenant_id', ${scope.tenantId}, true), set_config('dz23.company_id', ${scope.companyId}, true), set_config('dz23.business_unit_ids', '', true)`);
      return readSnapshot(tx, scope);
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }
}

async function readSnapshot(tx: DatabaseTransaction, scope: InventoryScope): Promise<ReconciliationSnapshot> {
  const t = scope.tenantId;
  const c = scope.companyId;
  const company = rows(await tx.execute(sql`
    SELECT product_id::text AS product_id, stock::text AS stock, stock_value_cents::text AS value FROM public.inventory_item_stock
     WHERE tenant_id = ${t} AND company_id = ${c} ORDER BY product_id`));
  const units = rows(await tx.execute(sql`
    SELECT business_unit_id::text AS unit, product_id::text AS product_id, stock::text AS stock FROM public.inventory_stock_balances
     WHERE tenant_id = ${t} AND company_id = ${c} ORDER BY business_unit_id, product_id`));
  const balances = rows(await tx.execute(sql`
    SELECT b.location_id::text AS location_id, l.business_unit_id::text AS unit, b.product_id::text AS product_id, b.lot_id::text AS lot_id,
           b.on_hand::text AS on_hand, b.reserved::text AS reserved, b.blocked::text AS blocked
      FROM public.inventory_location_balances AS b
      JOIN public.inventory_locations AS l ON l.tenant_id = b.tenant_id AND l.company_id = b.company_id AND l.id = b.location_id
     WHERE b.tenant_id = ${t} AND b.company_id = ${c} ORDER BY b.location_id, b.product_id, b.lot_id NULLS FIRST`));
  const ledgerByProduct = rows(await tx.execute(sql`
    SELECT product_id::text AS product_id, SUM(quantity)::text AS quantity, SUM(value_cents)::text AS value FROM public.inventory_stock_movements
     WHERE tenant_id = ${t} AND company_id = ${c} AND location_id IS NOT NULL GROUP BY product_id ORDER BY product_id`));
  const ledgerByBalance = rows(await tx.execute(sql`
    SELECT location_id::text AS location_id, product_id::text AS product_id, lot_id::text AS lot_id, SUM(quantity)::text AS quantity
      FROM public.inventory_stock_movements
     WHERE tenant_id = ${t} AND company_id = ${c} AND location_id IS NOT NULL GROUP BY location_id, product_id, lot_id`));
  const reservations = rows(await tx.execute(sql`
    SELECT location_id::text AS location_id, product_id::text AS product_id, lot_id::text AS lot_id, SUM(quantity)::text AS quantity
      FROM public.inventory_reservations
     WHERE tenant_id = ${t} AND company_id = ${c} AND status = 'ativa' GROUP BY location_id, product_id, lot_id`));
  const blocks = rows(await tx.execute(sql`
    SELECT block.location_id::text AS location_id, block.product_id::text AS product_id, block.lot_id::text AS lot_id, SUM(block.quantity)::text AS quantity
      FROM public.inventory_blocks AS block
     WHERE block.tenant_id = ${t} AND block.company_id = ${c} AND block.releases_block_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM public.inventory_blocks AS release
                        WHERE release.tenant_id = block.tenant_id AND release.company_id = block.company_id AND release.releases_block_id = block.id)
     GROUP BY block.location_id, block.product_id, block.lot_id`));
  const keyed = (row: Record<string, unknown>) => ({ locationId: String(row.location_id), productId: String(row.product_id), lotId: nullable(row.lot_id), qtyMilli: milli(row.quantity) });
  return {
    company: company.map((row) => ({ productId: String(row.product_id), qtyMilli: milli(row.stock), valueCents: centsOf(row.value) })),
    units: units.map((row) => ({ businessUnitId: String(row.unit), productId: String(row.product_id), qtyMilli: milli(row.stock) })),
    balances: balances.map((row) => ({
      locationId: String(row.location_id), businessUnitId: nullable(row.unit), productId: String(row.product_id), lotId: nullable(row.lot_id),
      onHandMilli: milli(row.on_hand), reservedMilli: milli(row.reserved), blockedMilli: milli(row.blocked),
    })),
    ledgerByProduct: ledgerByProduct.map((row) => ({ productId: String(row.product_id), qtyMilli: milli(row.quantity), valueCents: centsOf(row.value) })),
    ledgerByBalance: ledgerByBalance.map(keyed),
    activeReservations: reservations.map(keyed),
    openBlocks: blocks.map(keyed),
  };
}

/** Trilha fora do retrato (só leitura): grava direto, em transação própria da trilha. */
export type InventoryReconciliationAudit = (scope: InventoryScope, event: LedgerAuditEvent) => Promise<void>;

export class InventoryReconciliationDivergentError extends FinanceJobDegradedError {
  declare readonly code: 'INVENTORY_RECONCILIATION_DIVERGENT';

  constructor(readonly divergences: ReconciliationDivergence[]) {
    super('INVENTORY_RECONCILIATION_DIVERGENT',
      `A conferência do estoque achou ${divergences.length} divergência(s) entre os saldos e o razão. Nada foi corrigido; veja a trilha inventory.reconciliation.divergent.`);
    this.name = 'InventoryReconciliationDivergentError';
  }
}

export type InventoryReconciliationReport = { scope: InventoryScope; divergences: ReconciliationDivergence[] };

/**
 * O nível compara VALOR do estoque (centavos) em `found`/`expected`/`difference`, ou quantidade? FIX-F5-O3b (B7): `switch`
 * exaustivo — um nível novo sem classificação não compila (antes uma lista fixa deixava o nível novo de valor sair como
 * quantidade, com o número no resumo).
 */
export function isValueLevel(level: ReconciliationLevel): boolean {
  switch (level) {
    case 'empresa_x_razao_valor':
    case 'saldo_zero_com_valor':
      return true;
    case 'empresa_x_depositos':
    case 'unidade_x_depositos':
    case 'empresa_x_razao_quantidade':
    case 'deposito_x_razao':
    case 'reservado_x_reservas':
    case 'bloqueado_x_bloqueios':
      return false;
    default: {
      const unclassified: never = level;
      throw new Error(`nível de conferência sem classificação: ${String(unclassified)}`);
    }
  }
}

/**
 * A trilha de uma divergência. FIX-F5-O3 (M6, R-F5-08): nos níveis de VALOR o valor vai em chaves `*Cents` (o corte de custo
 * da trilha tira para quem não pode ver custo, inclusive no histórico do registro) e o resumo NÃO leva número (o resumo sai
 * na lista e no CSV para quem vê a área do estoque). FIX-O16A (T-O15-01): nos níveis de QUANTIDADE o resumo também sai sem
 * número (antes "diverge em N" mostrava a quantidade contada às cegas); `found`/`expected`/`difference` ficam em `after`
 * (o dono e quem aprova inventário conferem por eles) e a leitura da trilha corta essas chaves durante a contagem cega
 * (`audit-trail/audit-visibility.ts`, `auditEventForBlindCount`).
 */
export function reconciliationAuditEvent(divergence: ReconciliationDivergence): LedgerAuditEvent {
  const base = { action: 'inventory.reconciliation.divergent', resource: 'inventory_item_stock', recordId: divergence.productId };
  if (isValueLevel(divergence.level)) {
    const { found, expected, difference, ...where } = divergence;
    return {
      ...base,
      summary: `Conferência do estoque: ${divergence.level} — o valor do estoque não bate com o razão. Nada foi corrigido.`,
      after: { ...where, foundCents: found, expectedCents: expected, differenceCents: difference },
    };
  }
  return { ...base, summary: `Conferência do estoque: ${divergence.level} — a quantidade não bate. Nada foi corrigido.`, after: { ...divergence } };
}

/**
 * FIX-O19A (T-O18-04, R8-B-01): UM evento para os níveis de VALOR do mesmo produto na mesma rodada. Os dois níveis de valor
 * (`empresa_x_razao_valor` e `saldo_zero_com_valor`) só nascem juntos quando a quantidade da empresa é ZERO; dois eventos
 * "valor_oculto" do mesmo produto na trilha diriam "zero" a quem conta às cegas, pela simples contagem de linhas (lista,
 * histórico e CSV). O evento único guarda tudo para o dono e o aprovador: o primeiro nível e os seus `*Cents` no topo (a mesma
 * forma do evento de um nível) e, em `valueLevels`/`valueByLevel`, cada nível com os seus `*Cents`. A leitura da trilha corta
 * essas duas chaves durante a contagem cega (`audit-trail/audit-visibility.ts`): o evento sai com a mesma forma de qualquer
 * outro evento de valor. Com um só nível de valor, o evento é o de sempre (`reconciliationAuditEvent`).
 */
export function reconciliationValueAuditEvent(divergences: readonly ReconciliationDivergence[]): LedgerAuditEvent {
  const [first, ...rest] = divergences;
  if (first === undefined || !divergences.every((item) => isValueLevel(item.level) && item.productId === first.productId)) {
    throw new Error('reconciliationValueAuditEvent: só níveis de valor do mesmo produto');
  }
  if (rest.length === 0) return reconciliationAuditEvent(first);
  const event = reconciliationAuditEvent(first);
  const levels = divergences.map((item) => item.level);
  return {
    ...event,
    summary: `Conferência do estoque: ${levels.join(' e ')} — o valor do estoque não bate com o razão. Nada foi corrigido.`,
    after: {
      ...event.after,
      valueLevels: levels,
      valueByLevel: divergences.map((item) => ({ level: item.level, foundCents: item.found, expectedCents: item.expected, differenceCents: item.difference })),
    },
  };
}

/**
 * Os eventos da trilha de uma rodada: um por divergência de QUANTIDADE e no máximo UM de VALOR por produto (FIX-O19A), na ordem
 * das divergências (o de valor no lugar do primeiro nível de valor do produto).
 */
export function reconciliationAuditEvents(divergences: readonly ReconciliationDivergence[]): LedgerAuditEvent[] {
  const valueByProduct = new Map<string, ReconciliationDivergence[]>();
  for (const divergence of divergences) {
    if (!isValueLevel(divergence.level)) continue;
    const list = valueByProduct.get(divergence.productId);
    if (list) list.push(divergence);
    else valueByProduct.set(divergence.productId, [divergence]);
  }
  const events: LedgerAuditEvent[] = [];
  for (const divergence of divergences) {
    if (!isValueLevel(divergence.level)) {
      events.push(reconciliationAuditEvent(divergence));
      continue;
    }
    const group = valueByProduct.get(divergence.productId);
    if (group?.[0] === divergence) events.push(reconciliationValueAuditEvent(group));
  }
  return events;
}

/**
 * Confere UMA empresa: grava a trilha (sem corrigir) e devolve o relatório. O relatório (e o erro da rotina) traz TODAS as
 * divergências; a trilha junta os níveis de valor do mesmo produto num evento só (FIX-O19A).
 */
export async function reconcileCompanyInventory(source: InventoryReconciliationSource, audit: InventoryReconciliationAudit, scope: InventoryScope): Promise<InventoryReconciliationReport> {
  const divergences = findDivergences(await source.snapshot(scope));
  for (const event of reconciliationAuditEvents(divergences)) await audit(scope, event);
  return { scope, divergences };
}

/**
 * Função (e rota interna de teste) para várias empresas: cada uma no seu retrato, erro ISOLADO por empresa (uma que falha
 * não impede as outras; o erro volta no relatório dela).
 */
export async function runInventoryReconciliation(source: InventoryReconciliationSource, audit: InventoryReconciliationAudit, scopes: readonly InventoryScope[])
  : Promise<Array<InventoryReconciliationReport | { scope: InventoryScope; error: string }>> {
  const reports: Array<InventoryReconciliationReport | { scope: InventoryScope; error: string }> = [];
  for (const scope of scopes) {
    try {
      reports.push(await reconcileCompanyInventory(source, audit, scope));
    } catch (error) {
      reports.push({ scope, error: (error as { code?: string }).code ?? (error as Error).message });
    }
  }
  return reports;
}

export interface InventoryReconciliationRuntime {
  source: InventoryReconciliationSource;
  audit: InventoryReconciliationAudit;
}

/**
 * A rotina do worker (a B3 liga em `scheduler/operations-jobs.ts`). Uma empresa por rodada (o worker isola o erro por
 * empresa); divergência → `InventoryReconciliationDivergentError` (degrada a saúde, sem laço apertado).
 */
export function createInventoryReconciliationJob(runtime: (ctx: FinanceJobContext) => Promise<InventoryReconciliationRuntime | null>): FinanceJob {
  return {
    name: INVENTORY_RECONCILIATION_JOB,
    everyMs: INVENTORY_RECONCILIATION_EVERY_MS,
    async run(ctx) {
      const built = await runtime(ctx);
      if (!built) return { processed: 0, failed: 0 };
      const report = await reconcileCompanyInventory(built.source, built.audit, { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId });
      if (report.divergences.length > 0) throw new InventoryReconciliationDivergentError(report.divergences);
      return { processed: 1, failed: 0 };
    },
  };
}
