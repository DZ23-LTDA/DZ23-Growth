/**
 * F5-B7: serviço dos indicadores de estoque (curva ABC, giro e cobertura, mínimo/máximo e sugestão de compra). SÓ LEITURA.
 *
 * Fluxo (uma transação de leitura, um retrato):
 *   1. depósitos da empresa → recorte de quem pede (`visible`; dono: todos; outros: sem unidade + as unidades dele; lista de
 *      unidades vazia = só depósitos sem unidade). `locationId` fora do recorte, de outra empresa ou inexistente → 404 igual;
 *   2. fuso da empresa → período por data de negócio (relógio injetado);
 *   3. somas por produto NO BANCO, com teto (`maxProducts`; acima → 422 com a próxima ação);
 *   4. (reposição) pedidos de compra em aberto e múltiplo de compra, só nos depósitos do recorte.
 * Custo (R-F5-08): valores só para quem pode ver custo; os outros recebem quantidades (a ABC por quantidade), sem nenhum campo
 * de valor. O valor de abertura/fechamento só existe para a EMPRESA INTEIRA (custo por empresa, ADR-0007 §2.3): com recorte
 * por depósito ou unidade, giro e cobertura saem em quantidade. Ordem determinística (último critério = id).
 */
import { multiplyQty } from '../../../../shared/src/quantity.js';
import { InventoryLedgerError } from '../ledger/index.js';
import { ABC_DEFAULT_CUTS, classifyAbc } from './abc.js';
import { InventoryAnalyticsError } from './analytics.types.js';
import { resolveAnalyticsPeriod } from './period.js';
import { replenishmentStatus, suggestPurchase } from './replenishment.js';
import { turnover, turnoverByQuantity } from './turnover.js';

import type { AbcClass } from './abc.js';
import type {
  AnalyticsBaseQuery, AnalyticsContext, AnalyticsPeriod, InventoryAnalyticsBackend, ProductAggregateRow,
} from './analytics.types.js';
import type { ReplenishmentStatus } from './replenishment.js';

/** Teto de produtos por consulta (acima: 422, filtre por depósito ou produto). */
export const ANALYTICS_MAX_PRODUCTS = 10_000;
export const ANALYTICS_SOURCE = 'razão de estoque';

const collator = new Intl.Collator('pt-BR', { sensitivity: 'variant', numeric: true });
const byName = (left: { productName: string; productId: string }, right: { productName: string; productId: string }) =>
  collator.compare(left.productName, right.productName) || (left.productId < right.productId ? -1 : left.productId > right.productId ? 1 : 0);

export type AbcQuery = AnalyticsBaseQuery & { basis?: 'valor' | 'quantidade' };
export type ReplenishmentQuery = AnalyticsBaseQuery & { onlySuggested?: boolean };

interface ReportHeader {
  generatedAt: string;
  source: string;
  period: { from: string; to: string; days: number; timeZone: string };
  scope: { locationIds: string[]; wholeCompany: boolean };
  costVisible: boolean;
  page: number;
  pageSize: number;
  total: number;
}

export interface AbcItem {
  rank: number;
  productId: string;
  productName: string;
  cls: AbcClass;
  sharePpm: number;
  cumulativePpm: number;
  consumedQtyMilli: number;
  consumedValueCents?: number;
  noMovement: boolean;
}

export interface AbcReport extends ReportHeader {
  basis: 'valor' | 'quantidade';
  cuts: { aPpm: number; bPpm: number };
  summary: { A: { products: number }; B: { products: number }; C: { products: number }; totalConsumedValueCents?: number };
  items: AbcItem[];
}

export interface TurnoverValueBlock {
  cogsCents: number;
  openingValueCents: number;
  closingValueCents: number;
  averageValueCents: number;
  turns: string | null;
  coverageDays: string | null;
}

export interface TurnoverItem {
  productId: string;
  productName: string;
  consumedQtyMilli: number;
  openingQtyMilli: number;
  closingQtyMilli: number;
  averageQtyMilli: number;
  turnsByQuantity: string | null;
  coverageDaysByQuantity: string | null;
  /** Só para quem vê custo; nulo quando o recorte não é a empresa inteira (ou o razão não fecha: ver `ledgerConsistent`). */
  value?: TurnoverValueBlock | null;
  costUnknown?: boolean;
  /** Abertura/fechamento negativos = saldo fora do razão (a conferência da B2 acusa): o indicador não é calculado. */
  ledgerConsistent: boolean;
}

export type TurnoverValueBasis = 'empresa' | 'indisponivel_por_deposito' | 'sem_permissao';

/**
 * FIX-O11A (REQ-F5-025): linha de produto em contagem cega para quem não aprova inventário — sem o saldo e sem o que deixaria
 * deduzi-lo (abertura, fechamento, médio, giro, cobertura, valor; na reposição: em mãos, reservado, bloqueado, vencido, disponível,
 * sugestão e situação). O resto da linha (produto, consumo, mínimo/máximo, a receber) segue.
 */
export type BlindAnalyticsItem<T> = Partial<T> & { productId: string; productName: string; blindCount: true };

export interface TurnoverReport extends ReportHeader {
  valueBasis: TurnoverValueBasis;
  totals?: TurnoverValueBlock | null;
  items: Array<TurnoverItem | BlindAnalyticsItem<TurnoverItem>>;
  blindCountActive?: true;
}

export interface ReplenishmentItem {
  productId: string;
  productName: string;
  onHandMilli: number;
  reservedMilli: number;
  blockedMilli: number;
  expiredMilli: number;
  availableMilli: number;
  openPurchaseMilli: number;
  minMilli: number | null;
  maxMilli: number | null;
  multipleMilli: number | null;
  suggestedMilli: number;
  status: ReplenishmentStatus;
  consumedQtyMilli: number;
  coverageDaysByQuantity: string | null;
}

export interface ReplenishmentReport extends ReportHeader {
  limitsScope: 'empresa';
  items: Array<ReplenishmentItem | BlindAnalyticsItem<ReplenishmentItem>>;
  blindCountActive?: true;
}

interface Prepared {
  period: AnalyticsPeriod;
  locationIds: string[];
  wholeCompany: boolean;
  rows: ProductAggregateRow[];
  /** FIX-O11A: produto em contagem cega num depósito do recorte (para quem não aprova inventário). */
  blind: { active: boolean; hides(productId: string): boolean };
}

const NO_BLIND: Prepared['blind'] = Object.freeze({ active: false, hides: () => false });
/** FIX-O12B (T-O11-08): sem a porta das contagens cegas, quem não aprova não recebe saldo de nenhum produto do recorte. */
const HIDE_ALL_BLIND: Prepared['blind'] = Object.freeze({ active: true, hides: () => true });
const TURNOVER_BLIND_FIELDS = ['openingQtyMilli', 'closingQtyMilli', 'averageQtyMilli', 'turnsByQuantity', 'coverageDaysByQuantity', 'value', 'costUnknown', 'ledgerConsistent'] as const;
const REPLENISHMENT_BLIND_FIELDS = ['onHandMilli', 'reservedMilli', 'blockedMilli', 'expiredMilli', 'availableMilli', 'suggestedMilli', 'status', 'coverageDaysByQuantity'] as const;

function blinded<T extends { productId: string; productName: string }>(item: T, fields: readonly string[]): BlindAnalyticsItem<T> {
  const hidden = new Set(fields);
  return { ...Object.fromEntries(Object.entries(item).filter(([field]) => !hidden.has(field))) as Partial<T>, productId: item.productId, productName: item.productName, blindCount: true };
}

export interface InventoryAnalyticsDeps<Tx> {
  backend: InventoryAnalyticsBackend<Tx>;
  now?: () => Date;
  maxProducts?: number;
}

export class InventoryAnalyticsService<Tx> {
  private readonly now: () => Date;
  private readonly maxProducts: number;

  constructor(private readonly deps: InventoryAnalyticsDeps<Tx>) {
    this.now = deps.now ?? (() => new Date());
    this.maxProducts = deps.maxProducts ?? ANALYTICS_MAX_PRODUCTS;
  }

  async abc(ctx: AnalyticsContext, query: AbcQuery): Promise<AbcReport> {
    const now = this.now();
    const prepared = await this.deps.backend.readTransaction(ctx.scope, (tx) => this.prepare(tx, ctx, query, now));
    const basis = ctx.canViewCost && query.basis !== 'quantidade' ? 'valor' : 'quantidade';
    const rowById = new Map(prepared.rows.map((row) => [row.productId, row]));
    // Saída líquida negativa (mais devolução que saída no período) pesa zero na curva.
    const classified = classifyAbc(prepared.rows.map((row) => ({ productId: row.productId, weight: Math.max(0, basis === 'valor' ? row.consumedValueCents : row.consumedQtyMilli) })));
    const items = classified.map((entry): AbcItem => {
      const row = rowById.get(entry.productId)!;
      return {
        rank: entry.rank, productId: row.productId, productName: row.productName, cls: entry.cls, sharePpm: entry.sharePpm, cumulativePpm: entry.cumulativePpm,
        consumedQtyMilli: row.consumedQtyMilli, ...(ctx.canViewCost ? { consumedValueCents: row.consumedValueCents } : {}), noMovement: entry.weight === 0,
      };
    });
    const count = (cls: AbcClass) => items.filter((item) => item.cls === cls).length;
    return {
      ...this.header(now, ctx, prepared, query, items.length),
      basis,
      cuts: { aPpm: ABC_DEFAULT_CUTS.aPpm, bPpm: ABC_DEFAULT_CUTS.bPpm },
      summary: {
        A: { products: count('A') }, B: { products: count('B') }, C: { products: count('C') },
        ...(ctx.canViewCost ? { totalConsumedValueCents: prepared.rows.reduce((sum, row) => sum + row.consumedValueCents, 0) } : {}),
      },
      items: this.page(items, query),
    };
  }

  async turnover(ctx: AnalyticsContext, query: AnalyticsBaseQuery): Promise<TurnoverReport> {
    const now = this.now();
    const prepared = await this.deps.backend.readTransaction(ctx.scope, (tx) => this.prepare(tx, ctx, query, now));
    const valueBasis: TurnoverValueBasis = !ctx.canViewCost ? 'sem_permissao' : prepared.wholeCompany ? 'empresa' : 'indisponivel_por_deposito';
    const days = prepared.period.days;
    let totals = { cogs: 0, opening: 0, closing: 0, consistent: true };
    const items = [...prepared.rows].sort(byName).map((row): TurnoverItem => {
      const openingQty = row.onHandMilli - row.qtySinceFromMilli;
      const closingQty = row.onHandMilli - row.qtySinceToMilli;
      const qtyConsistent = openingQty >= 0 && closingQty >= 0;
      const byQuantity = qtyConsistent ? turnoverByQuantity({ consumedQtyMilli: row.consumedQtyMilli, openingQtyMilli: openingQty, closingQtyMilli: closingQty, days }) : null;
      let value: TurnoverValueBlock | null = null;
      let valueConsistent = true;
      if (valueBasis === 'empresa') {
        const openingValue = row.companyValueCents - row.valueSinceFromCents;
        const closingValue = row.companyValueCents - row.valueSinceToCents;
        valueConsistent = openingValue >= 0 && closingValue >= 0;
        if (valueConsistent) {
          const result = turnover({ cogsCents: row.consumedValueCents, openingValueCents: openingValue, closingValueCents: closingValue, days });
          value = { cogsCents: row.consumedValueCents, openingValueCents: openingValue, closingValueCents: closingValue, averageValueCents: result.averageCents, turns: result.turns, coverageDays: result.coverageDays };
          totals = { cogs: totals.cogs + row.consumedValueCents, opening: totals.opening + openingValue, closing: totals.closing + closingValue, consistent: totals.consistent };
        } else {
          totals.consistent = false;
        }
      }
      return {
        productId: row.productId, productName: row.productName, consumedQtyMilli: row.consumedQtyMilli,
        openingQtyMilli: Math.max(0, openingQty), closingQtyMilli: Math.max(0, closingQty), averageQtyMilli: byQuantity?.averageQtyMilli ?? 0,
        turnsByQuantity: byQuantity?.turns ?? null, coverageDaysByQuantity: byQuantity?.coverageDays ?? null,
        ...(ctx.canViewCost ? { value, costUnknown: row.costUnknown } : {}),
        ledgerConsistent: qtyConsistent && valueConsistent,
      };
    });
    let totalsBlock: TurnoverValueBlock | null = null;
    if (valueBasis === 'empresa' && totals.consistent) {
      const result = turnover({ cogsCents: totals.cogs, openingValueCents: totals.opening, closingValueCents: totals.closing, days });
      totalsBlock = { cogsCents: totals.cogs, openingValueCents: totals.opening, closingValueCents: totals.closing, averageValueCents: result.averageCents, turns: result.turns, coverageDays: result.coverageDays };
    }
    // FIX-O11A: com produto em contagem cega no recorte, o total da empresa deixaria deduzir o valor dele — some (null).
    const anyBlind = prepared.blind.active && prepared.rows.some((row) => prepared.blind.hides(row.productId));
    const shown = items.map((item) => (prepared.blind.hides(item.productId) ? blinded(item, TURNOVER_BLIND_FIELDS) : item));
    return { ...this.header(now, ctx, prepared, query, items.length), valueBasis, ...(ctx.canViewCost ? { totals: anyBlind ? null : totalsBlock } : {}), items: this.page(shown, query),
      ...(prepared.blind.active ? { blindCountActive: true as const } : {}) };
  }

  async replenishment(ctx: AnalyticsContext, query: ReplenishmentQuery): Promise<ReplenishmentReport> {
    const now = this.now();
    const repository = this.deps.backend.repository;
    // Tudo no MESMO retrato: saldo, pedidos em aberto e múltiplo (um recebimento confirmado no meio não conta duas vezes).
    const { prepared, selected, pageLines, multiples } = await this.deps.backend.readTransaction(ctx.scope, async (tx) => {
      const base = await this.prepare(tx, ctx, query, now);
      const open = base.locationIds.length === 0 ? [] : await repository.openPurchases(tx, ctx.scope, {
        locationIds: base.locationIds, ...(query.productId ? { productId: query.productId.toLowerCase() } : {}),
      });
      const openByProduct = new Map<string, number>();
      for (const row of open) openByProduct.set(row.productId, (openByProduct.get(row.productId) ?? 0) + multiplyQty(row.openQtyMilli, row.factor4));
      const lines = [...base.rows].sort(byName).map((row) => {
        const availableMilli = Math.max(0, row.onHandMilli - row.reservedMilli - row.blockedMilli - row.expiredFreeMilli);
        const input = { availableMilli, minMilli: row.minStockMilli, maxMilli: row.maxStockMilli, openPurchaseMilli: openByProduct.get(row.productId) ?? 0 };
        return { row, input, status: replenishmentStatus(input) };
      });
      // FIX-O11A: em "só sugeridos" o produto em contagem cega nunca entra (entrar ou não revelaria a situação do saldo).
      const chosen = query.onlySuggested ? lines.filter((line) => line.status === 'comprar' && !base.blind.hides(line.row.productId)) : lines;
      const onPage = this.page(chosen, query);
      const toBuy = onPage.filter((line) => line.status === 'comprar').map((line) => line.row.productId);
      const factors = toBuy.length === 0 ? new Map<string, number>() : await repository.purchaseMultiples(tx, ctx.scope, { locationIds: base.locationIds, productIds: toBuy });
      return { prepared: base, selected: chosen, pageLines: onPage, multiples: factors };
    });
    const items = pageLines.map(({ row, input, status }): ReplenishmentItem => {
      const factor4 = multiples.get(row.productId);
      const multipleMilli = factor4 === undefined ? null : multiplyQty(1_000, factor4);
      const byQuantity = turnoverByQuantity({ consumedQtyMilli: row.consumedQtyMilli, openingQtyMilli: Math.max(0, row.onHandMilli - row.qtySinceFromMilli),
        closingQtyMilli: Math.max(0, row.onHandMilli - row.qtySinceToMilli), days: prepared.period.days });
      return {
        productId: row.productId, productName: row.productName, onHandMilli: row.onHandMilli, reservedMilli: row.reservedMilli, blockedMilli: row.blockedMilli,
        expiredMilli: row.expiredFreeMilli, availableMilli: input.availableMilli, openPurchaseMilli: input.openPurchaseMilli, minMilli: input.minMilli, maxMilli: input.maxMilli,
        multipleMilli: multipleMilli !== null && multipleMilli > 0 ? multipleMilli : null,
        suggestedMilli: suggestPurchase({ ...input, multipleMilli: multipleMilli !== null && multipleMilli > 0 ? multipleMilli : null }), status,
        consumedQtyMilli: row.consumedQtyMilli, coverageDaysByQuantity: byQuantity.coverageDays,
      };
    });
    const shown = items.map((item) => (prepared.blind.hides(item.productId) ? blinded(item, REPLENISHMENT_BLIND_FIELDS) : item));
    return { ...this.header(now, ctx, prepared, query, selected.length), limitsScope: 'empresa', items: shown, ...(prepared.blind.active ? { blindCountActive: true as const } : {}) };
  }

  private async prepare(tx: Tx, ctx: AnalyticsContext, query: AnalyticsBaseQuery, now: Date): Promise<Prepared> {
    const repository = this.deps.backend.repository;
    const all = await repository.locations(tx, ctx.scope);
    const visible = all.filter((location) => ctx.visible(location));
    let chosen = visible;
    if (query.locationId !== undefined) {
      const wanted = query.locationId.toLowerCase();
      chosen = visible.filter((location) => location.id.toLowerCase() === wanted);
      // Fora do alcance, de outra empresa ou inexistente: o mesmo 404 (nada revela que existe).
      if (chosen.length === 0) throw new InventoryLedgerError('INVENTORY_LOCATION_NOT_FOUND');
    }
    const period = resolveAnalyticsPeriod({ ...(query.from ? { from: query.from } : {}), ...(query.to ? { to: query.to } : {}) },
      await repository.businessTimeZone(tx, ctx.scope), now);
    const locationIds = chosen.map((location) => location.id);
    const wholeCompany = query.locationId === undefined && all.length > 0 && visible.length === all.length;
    if (locationIds.length === 0) return { period, locationIds, wholeCompany, rows: [], blind: NO_BLIND };
    const rows = await repository.productAggregates(tx, ctx.scope, {
      locationIds, ...(query.productId ? { productId: query.productId.toLowerCase() } : {}), fromInstant: period.fromInstant,
      toInstantExclusive: period.toInstantExclusive, today: period.today, limit: this.maxProducts + 1,
    });
    if (rows.length > this.maxProducts) {
      throw new InventoryAnalyticsError('INVENTORY_ANALYTICS_TOO_MANY_PRODUCTS',
        `Mais de ${this.maxProducts.toLocaleString('pt-BR')} produtos neste recorte. Filtre por depósito ou por produto e consulte de novo.`, { maxProducts: this.maxProducts });
    }
    return { period, locationIds, wholeCompany, rows, blind: await this.blindOf(tx, ctx, locationIds) };
  }

  /**
   * FIX-O11A (REQ-F5-025): contagem cega ativa num depósito do recorte → para quem não aprova inventário o produto sai do giro e
   * da reposição sem o saldo (depósito inteiro em contagem: todos os produtos). No MESMO retrato da leitura.
   * FIX-O12B (T-O11-08): falha FECHADA — sem a porta `blindCounts` não dá para saber o que está em contagem, então, para quem
   * não aprova, todo produto do recorte sai sem saldo (nunca o saldo entregue por omissão da porta).
   */
  private async blindOf(tx: Tx, ctx: AnalyticsContext, locationIds: readonly string[]): Promise<Prepared['blind']> {
    if (!ctx.hideBlindCounts || locationIds.length === 0) return NO_BLIND;
    if (!this.deps.backend.blindCounts) return HIDE_ALL_BLIND;
    const counts = await this.deps.backend.blindCounts(tx, ctx.scope, locationIds);
    if (counts.length === 0) return NO_BLIND;
    const whole = counts.some((count) => count.productIds === null);
    const listed = new Set(counts.flatMap((count) => (count.productIds ?? []).map((productId) => productId.toLowerCase())));
    return { active: true, hides: (productId) => whole || listed.has(productId.toLowerCase()) };
  }

  private header(now: Date, ctx: AnalyticsContext, prepared: Prepared, query: AnalyticsBaseQuery, total: number): ReportHeader {
    return {
      generatedAt: now.toISOString(),
      source: ANALYTICS_SOURCE,
      period: { from: prepared.period.from, to: prepared.period.to, days: prepared.period.days, timeZone: prepared.period.timeZone },
      scope: { locationIds: prepared.locationIds, wholeCompany: prepared.wholeCompany },
      costVisible: ctx.canViewCost,
      page: query.page,
      pageSize: query.pageSize,
      total,
    };
  }

  private page<T>(items: readonly T[], query: AnalyticsBaseQuery): T[] {
    const start = (query.page - 1) * query.pageSize;
    return items.slice(start, start + query.pageSize);
  }
}
