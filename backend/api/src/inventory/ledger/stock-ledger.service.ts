/**
 * F5-B2 (ADR-0007 §2.1, §2.3, §2.5–§2.11): o serviço do razão de estoque — a ÚNICA porta que grava movimento, saldos e
 * valor. Implementa `StockLedgerPort` sobre um `StockLedgerRepository<Tx>` (Postgres ou memória).
 *
 * `post(tx, scope, actorId, requests)` roda na transação do chamador, que já travou o documento de origem (T1):
 *   0. confere os pedidos (forma, tipo × campos, valor só onde é permitido) e lê fuso da empresa, catálogo, depósitos, lotes e originais;
 *   1. T2 — trava as reservas do dono citadas (`consumeReservation`) e cria/obtém os lotes novos (`newLot`, lot-upsert);
 *   2. T3 empresa → T4 unidade → T5 depósito × lote (com FEFO, TODAS as linhas do produto no depósito) — tudo travado ANTES
 *      de aplicar, agrupado só para travar uma vez (cada pedido continua um movimento com a sua chave);
 *   3. idempotência depois das travas: chave já gravada com o mesmo fingerprint → devolve o gravado (`replayed`); outro →
 *      409 INVENTORY_IDEMPOTENCY_CONFLICT;
 *   4. aplica NA ORDEM DOS PEDIDOS: FEFO, consumo da reserva (baixa `reserved` antes da saída), disponível, valor pelo
 *      `inventory-math` (saída pelo médio; estorno pelo valor exato menos o já devolvido; devolução parcial proporcional com
 *      teto; devolução de compra limitada ao valor em estoque; transferência copia o par; produção = Σ consumos + adicional;
 *      sobra pelo médio atual ou pelo último médio do caminho novo), um UPDATE da empresa por movimento (corrente
 *      previous/resulting), os três saldos e o movimento;
 *   5. fato contábil por operação na mesma transação (`InventoryAccountingPort`, T7) e trilha dos componentes zerados.
 * Sem `pg_advisory_xact_lock`. Impasse, serialização ou corrida da chave → 409 INVENTORY_CONCURRENT_UPDATE.
 */
import { createHash } from 'node:crypto';

import { businessToday, zonedInstant } from '../../../../shared/src/business-date.js';
import { applyEntry, applyOutflow, applyValuedOutflow, proportionalValue } from '../../../../shared/src/inventory-math.js';
import { assertQtyMilli, formatQuantityBR, InventoryMathError, multiplyQty } from '../../../../shared/src/quantity.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { isExpired, pickFefo } from './fefo.js';
import { lotKey, normalizeNewLot, upsertNewLots } from './lot-upsert.js';
import { InventoryAccountingRecorder } from '../../accounting-events/inventory-accounting.recorder.js';
import { businessTimeZoneOf } from '../../companies/business-time-zone.js';
import {
  AVERAGE_OUTFLOW_KINDS, DOCUMENT_REVERSIBLE_KINDS, EXPIRED_REFUSED_KINDS, INBOUND_KINDS, InventoryLedgerError, MANUALLY_REVERSIBLE_KINDS, RETURN_OF, SALE_LIKE_KINDS,
  STOCK_MOVEMENT_KINDS, TWO_WAY_KINDS, VALUE_ALLOWED_KINDS, availabilityKey,
} from './stock-ledger.types.js';

import type { InventoryAccountingPort } from './inventory-accounting.port.js';
import type {
  CompanyStockRow, LedgerLocationRow, LedgerLotRow, LedgerNewLot, LedgerProductRow, LedgerReservationRow, LocationBalanceRow, LocationKey,
  LocationPair, ReturnedTotals, StockLedgerRepository, StoredMovementRow,
} from './stock-ledger.repository.js';
import type {
  InventoryScope, PostOptions, PostedMovement, RoundedToZeroComponent, StockLedgerPort, StockMovementKind, StockMovementOrigin,
  StockMovementRequest, StockPosition,
} from './stock-ledger.types.js';

export interface StockLedgerDeps<Tx> {
  /** Fato contábil (F5-H1). Padrão: o `InventoryAccountingRecorder` (grava o fato na mesma transação, decisão 18); `NoopInventoryAccountingPort` desliga. */
  accounting?: InventoryAccountingPort<Tx>;
  /** Dia fixo (AAAA-MM-DD) do FEFO e do vencimento, para teste. Sem ele: o dia de `now` no fuso da EMPRESA, lido na transação recebida. */
  today?: () => string;
  /** Relógio. Padrão: agora. */
  now?: () => Date;
}

/**
 * FIX-F5-O3b (R1), FUSO-EMPRESA: o fim do dia `date` (AAAA-MM-DD) no fuso da empresa — o instante em que o dia seguinte começa
 * lá (o lote que vence em `date` ainda sai em `date` e está vencido a partir deste instante). Devolve ISO-8601 em UTC. O
 * deslocamento vem do próprio fuso (horário de verão antigo incluído), nunca fixado à mão.
 */
export function businessEndOfDay(date: string, timeZone: string): string {
  const day = new Date(`${date}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date) || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== date) {
    throw new InventoryLedgerError('INVENTORY_REQUEST_INVALID', 'Data inexistente ou fora do formato AAAA-MM-DD para calcular o fim do dia.');
  }
  return zonedInstant(date, 24 * 60, timeZone).toISOString();
}

/* ------------------------------------------------------------------------------------------------
 * Fingerprint e normalização
 * ---------------------------------------------------------------------------------------------- */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const ORIGIN_KIND = /^[a-z][a-z0-9_]{0,59}$/u;
const KINDS = new Set<string>(STOCK_MOVEMENT_KINDS);

function canonical(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map((field) => `${JSON.stringify(field)}:${canonical((value as Record<string, unknown>)[field])}`).join(',')}}`;
}

/**
 * SHA-256 do JSON canônico do pedido (ADR-0007 §2.10): kind, productId, locationId, lotId (o pedido, não o lote do FEFO),
 * newLot, qtyMilli, valueCents, direction, reversesMovementId, returnsMovementId, consumeReservation, origin. Fora: reason,
 * ator, horários e `posSaleId`.
 */
export function stockRequestFingerprint(request: StockMovementRequest): string {
  const newLot = request.newLot
    ? { code: request.newLot.code?.trim().toLocaleUpperCase('pt-BR'), expiresOn: request.newLot.expiresOn ?? null, manufacturedOn: request.newLot.manufacturedOn ?? null, supplierPartyId: request.newLot.supplierPartyId ?? null }
    : null;
  return createHash('sha256').update(canonical({
    kind: request.kind,
    productId: request.productId.toLowerCase(),
    locationId: request.locationId.toLowerCase(),
    lotId: request.lotId?.toLowerCase() ?? null,
    newLot,
    qtyMilli: request.qtyMilli,
    valueCents: request.valueCents ?? null,
    direction: request.direction ?? null,
    reversesMovementId: request.reversesMovementId?.toLowerCase() ?? null,
    returnsMovementId: request.returnsMovementId?.toLowerCase() ?? null,
    consumeReservation: request.consumeReservation ?? null,
    origin: { kind: request.origin.kind, id: request.origin.id, lineId: request.origin.lineId ?? null },
  })).digest('hex');
}

type Normalized = {
  index: number;
  kind: StockMovementKind;
  productId: string;
  locationId: string;
  lotId: string | null;
  newLot: LedgerNewLot | null;
  qtyMilli: number;
  valueCents: number | undefined;
  direction: 'in' | 'out' | null;
  reversesMovementId: string | null;
  returnsMovementId: string | null;
  reservation: { kind: string; id: string; lineId: string } | null;
  origin: { kind: string; id: string; lineId: string | null };
  effectKey: string;
  reason: string;
  posSaleId: string | null;
  fingerprint: string;
};

const invalid = (index: number, message: string) => new InventoryLedgerError('INVENTORY_REQUEST_INVALID', `Pedido ${index + 1}: ${message}`, { requestIndex: index });

function normalize(request: StockMovementRequest, index: number): Normalized {
  if (!request || typeof request !== 'object') throw invalid(index, 'envie um objeto com o movimento.');
  if (!KINDS.has(request.kind)) throw invalid(index, 'tipo de movimento desconhecido.');
  const kind = request.kind;
  if (!UUID.test(request.productId ?? '')) throw invalid(index, 'produto: use o id (UUID) do item ou da variação.');
  if (!UUID.test(request.locationId ?? '')) throw invalid(index, 'depósito: use o id (UUID) do depósito.');
  if (request.lotId !== null && (typeof request.lotId !== 'string' || !UUID.test(request.lotId))) throw invalid(index, 'lote: use o id (UUID) do lote ou null.');
  let qtyMilli: number;
  try {
    qtyMilli = assertQtyMilli(request.qtyMilli, 'qtyMilli');
  } catch (error) {
    throw toLedgerError(error);
  }
  if (qtyMilli === 0) throw new InventoryLedgerError('INVENTORY_QUANTITY_INVALID', `Pedido ${index + 1}: quantidade precisa ser maior que zero.`, { requestIndex: index });
  if (request.valueCents !== undefined) {
    if (!VALUE_ALLOWED_KINDS.has(kind)) {
      throw new InventoryLedgerError('INVENTORY_VALUE_NOT_ALLOWED', undefined, { requestIndex: index, kind });
    }
    if (typeof request.valueCents !== 'number' || !Number.isSafeInteger(request.valueCents) || request.valueCents < 0) {
      throw new InventoryLedgerError('INVENTORY_VALUE_INVALID', undefined, { requestIndex: index });
    }
  }
  const reverses = request.reversesMovementId ?? null;
  const returns = request.returnsMovementId ?? null;
  if (reverses !== null && returns !== null) throw invalid(index, 'use estorno total (reversesMovementId) OU devolução (returnsMovementId), nunca os dois.');
  for (const [label, value] of [['reversesMovementId', reverses], ['returnsMovementId', returns]] as const) {
    if (value !== null && !UUID.test(value)) throw invalid(index, `${label}: use o id (UUID) do movimento original.`);
  }
  const isReturnKind = RETURN_OF[kind] !== undefined;
  if (isReturnKind && reverses === null && returns === null) throw invalid(index, 'estorno e devolução precisam do movimento original (reversesMovementId ou returnsMovementId).');
  if (kind === 'purchase_return' && returns === null) throw invalid(index, 'devolução de compra precisa do recebimento original (returnsMovementId).');
  if (kind === 'purchase_return' && reverses !== null) throw invalid(index, 'devolução de compra usa returnsMovementId (o recebimento original).');
  if (kind === 'adjustment' && returns !== null) throw invalid(index, 'o estorno manual usa reversesMovementId.');
  // `sale_output` com estorno só existe para tirar de novo o que uma devolução do cliente pôs de volta (PEND-328; a original é conferida em `checkItem`).
  const undoesReturn = kind === 'sale_output' && reverses !== null;
  if (!isReturnKind && kind !== 'purchase_return' && kind !== 'adjustment' && !undoesReturn && (reverses !== null || returns !== null)) {
    throw new InventoryLedgerError('INVENTORY_MOVEMENT_NOT_REVERSIBLE', `Pedido ${index + 1}: o tipo ${kind} não estorna nem devolve movimento.`, { requestIndex: index });
  }
  const direction = request.direction ?? null;
  if (direction !== null && direction !== 'in' && direction !== 'out') throw invalid(index, 'sentido: use "in" (sobra) ou "out" (falta).');
  if (TWO_WAY_KINDS.has(kind) && reverses === null && direction === null) throw invalid(index, 'ajuste precisa do sentido: "out" (falta) ou "in" (sobra).');
  if (!TWO_WAY_KINDS.has(kind) && direction !== null) {
    const natural = INBOUND_KINDS.has(kind) || isReturnKind || kind === 'transfer_in' ? 'in' : 'out';
    if (direction !== natural) throw invalid(index, `o sentido do tipo ${kind} é "${natural}".`);
  }
  const reservation = request.consumeReservation ?? null;
  if (reservation !== null) {
    if (!AVERAGE_OUTFLOW_KINDS.has(kind)) throw invalid(index, 'só saída consome reserva.');
    if (!['venda', 'ordem_servico', 'manual'].includes(reservation.kind) || !reservation.id || !reservation.lineId
      || String(reservation.id).length > 200 || String(reservation.lineId).length > 200) {
      throw invalid(index, 'reserva: informe o dono (venda, ordem_servico ou manual), o documento e a linha.');
    }
  }
  const entersWithLot = INBOUND_KINDS.has(kind) || (TWO_WAY_KINDS.has(kind) && direction === 'in' && reverses === null);
  if (request.newLot !== undefined && request.newLot !== null) {
    if (!entersWithLot) throw invalid(index, 'lote novo só vem numa entrada.');
    if (request.lotId !== null) throw invalid(index, 'use o lote existente (lotId) OU um lote novo (newLot), nunca os dois.');
  }
  const origin = request.origin;
  if (!origin || typeof origin.kind !== 'string' || !ORIGIN_KIND.test(origin.kind)) throw invalid(index, 'origem: tipo em minúsculas (letras, números e _).');
  if (typeof origin.id !== 'string' || origin.id.length < 1 || origin.id.length > 200) throw invalid(index, 'origem: informe o id do documento (1 a 200 caracteres).');
  if (origin.lineId !== undefined && (typeof origin.lineId !== 'string' || origin.lineId.length < 1 || origin.lineId.length > 200)) {
    throw invalid(index, 'origem: a linha tem de 1 a 200 caracteres.');
  }
  if (typeof request.effectKey !== 'string' || request.effectKey.length < 1 || request.effectKey.length > 240 || request.effectKey.includes('#')) {
    throw invalid(index, 'chave de efeito: de 1 a 240 caracteres, sem "#" (reservado para o FEFO repartido).');
  }
  if (typeof request.reason !== 'string' || request.reason.trim() === '' || request.reason.length > 500) throw invalid(index, 'motivo: escreva de 1 a 500 caracteres.');
  if (request.posSaleId !== undefined && (!UUID.test(request.posSaleId) || (kind !== 'pos_sale' && kind !== 'pos_reversal'))) {
    throw invalid(index, 'venda do PDV só em pos_sale/pos_reversal, com o id (UUID) da venda.');
  }
  return {
    index,
    kind,
    productId: request.productId.toLowerCase(),
    locationId: request.locationId.toLowerCase(),
    lotId: request.lotId?.toLowerCase() ?? null,
    newLot: request.newLot ? normalizeNewLot(request.productId.toLowerCase(), request.newLot) : null,
    qtyMilli,
    valueCents: request.valueCents,
    direction: TWO_WAY_KINDS.has(kind) ? direction : (INBOUND_KINDS.has(kind) || isReturnKind || kind === 'transfer_in' ? 'in' : 'out'),
    reversesMovementId: reverses?.toLowerCase() ?? null,
    returnsMovementId: returns?.toLowerCase() ?? null,
    reservation: reservation ? { kind: reservation.kind, id: String(reservation.id), lineId: String(reservation.lineId) } : null,
    origin: { kind: origin.kind, id: origin.id, lineId: origin.lineId ?? null },
    effectKey: request.effectKey,
    reason: request.reason.trim(),
    posSaleId: request.posSaleId?.toLowerCase() ?? null,
    fingerprint: stockRequestFingerprint(request),
  };
}

/** Erros da matemática compartilhada viram erro do razão com o mesmo código (posição inválida = saldos inconsistentes). */
function toLedgerError(error: unknown): unknown {
  if (!(error instanceof InventoryMathError)) return error;
  if (error.code === 'INVENTORY_POSITION_INVALID') return new InventoryLedgerError('INVENTORY_LEDGER_INCONSISTENT', error.message);
  return new InventoryLedgerError(error.code, error.message);
}

function math<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    throw toLedgerError(error);
  }
}

/**
 * Sobra (ADR-0007 §2.6 (2)): `divideRoundHalfEven(valorRef × qtdSobra, qtdRef)`, sem limite ao saldo. A F5-B5 leva esta
 * função para `inventory-math.ts` (`surplusValue`, ADR-0007 §5); até lá ela fica aqui, com o mesmo arredondamento NBR 5891.
 */
export function surplusValueCents(reference: StockPosition, surplusQtyMilli: number): number {
  const value = divideRoundHalfEven(BigInt(reference.valueCents) * BigInt(surplusQtyMilli), BigInt(reference.qtyMilli));
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < 0n) throw new InventoryLedgerError('INVENTORY_VALUE_INVALID', 'Valor da sobra acima do limite seguro de centavos.');
  return Number(value);
}

/* ------------------------------------------------------------------------------------------------
 * Kit e ficha técnica (ADR-0007 §2.2): consumo = multiplyQty(qtd, fator4), por componente e por operação
 * ---------------------------------------------------------------------------------------------- */

/** Texto `numeric(14,4)` do banco ("2.0000", "0.3333") → fator inteiro ×10⁴, sem float. */
export function numericToFactor4(text: string): number {
  const match = /^(\d+)(?:\.(\d{1,4}))?$/u.exec(String(text).trim());
  if (!match) throw new InventoryLedgerError('INVENTORY_QUANTITY_INVALID', 'Quantidade do componente fora do formato numeric(14,4).');
  const value = BigInt(match[1]!) * 10_000n + BigInt((match[2] ?? '').padEnd(4, '0'));
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new InventoryLedgerError('INVENTORY_QUANTITY_INVALID', 'Quantidade do componente acima do limite.');
  return Number(value);
}

function exactQuantityText(qtyMilli: number, factor4: number): string {
  const scaled = BigInt(qtyMilli) * BigInt(factor4);
  const integer = (scaled / 10_000_000n).toString();
  const decimal = (scaled % 10_000_000n).toString().padStart(7, '0');
  return `${integer}.${decimal}`;
}

export interface KitExpansionInput {
  kitProductId: string;
  qtyMilli: number;
  components: ReadonlyArray<{ productId: string; factor4: number }>;
  origin: StockMovementOrigin;
}

/**
 * Expande o kit/ficha em consumo por componente (NBR 5891 em 3 casas, por componente e por operação). Componente que
 * arredonda para 0,000 não gera pedido e volta em `roundedToZero` (o `post` grava a trilha `inventory.component.rounded_to_zero`).
 */
export function expandKitComponents(input: KitExpansionInput): {
  components: Array<{ productId: string; qtyMilli: number }>;
  roundedToZero: RoundedToZeroComponent[];
} {
  const components: Array<{ productId: string; qtyMilli: number }> = [];
  const roundedToZero: RoundedToZeroComponent[] = [];
  for (const component of input.components) {
    const qtyMilli = math(() => multiplyQty(input.qtyMilli, component.factor4));
    if (qtyMilli === 0) {
      roundedToZero.push({
        kitProductId: input.kitProductId, componentProductId: component.productId, qtyMilli: input.qtyMilli, factor4: component.factor4,
        exactQuantity: exactQuantityText(input.qtyMilli, component.factor4), origin: input.origin,
      });
      continue;
    }
    components.push({ productId: component.productId, qtyMilli });
  }
  return { components, roundedToZero };
}

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

type BalanceState = { row: LocationBalanceRow; onHand: number; reserved: number; blocked: number };
type CompanyState = { qty: number; value: number; costUnknown: boolean; min: number | null };
type Portion = { lotId: string | null; qtyMilli: number; valueCents: number };

const balanceKey = (locationId: string, productId: string, lotId: string | null) => `${locationId}|${productId}|${lotId ?? ''}`;
const ownerKey = (owner: { kind: string; id: string; lineId: string }) => `${owner.kind}|${owner.id}|${owner.lineId}`;
const effectBase = (key: string) => key.replace(/#\d+$/u, '');
const effectSuffix = (key: string) => {
  const match = /#(\d+)$/u.exec(key);
  return match ? Number(match[1]) : 0;
};

export class StockLedgerService<Tx> implements StockLedgerPort<Tx> {
  private readonly accounting: InventoryAccountingPort<Tx>;
  private readonly now: () => Date;

  constructor(private readonly repository: StockLedgerRepository<Tx>, private readonly deps: StockLedgerDeps<Tx> = {}) {
    // F5 onda 6 (junção): o fato contábil do estoque (H1) nasce na MESMA transação do movimento, em todos os razões que não
    // passam outra porta (no Postgres lê pela própria tx; em memória, pelo repositório). `NoopInventoryAccountingPort` desliga.
    this.accounting = deps.accounting ?? new InventoryAccountingRecorder<Tx>({ movements: repository });
    this.now = deps.now ?? (() => new Date());
  }

  async post(tx: Tx, scope: InventoryScope, actorId: string, requests: StockMovementRequest[], options: PostOptions<Tx> = {}): Promise<PostedMovement[]> {
    try {
      return await this.postInside(tx, scope, actorId, requests, options);
    } catch (error) {
      throw this.repository.translateError(toLedgerError(error));
    }
  }

  /**
   * Depósito padrão de venda da unidade (sem unidade → o da empresa). Empresa ou unidade SEM nenhum depósito (criada
   * depois da abertura da F5-B1) ganha o mesmo depósito que a abertura cria; com depósito mas sem padrão →
   * 409 INVENTORY_DEFAULT_LOCATION_MISSING (não cai no da empresa).
   */
  async resolveDefaultSalesLocation(tx: Tx, scope: InventoryScope, actorId: string, businessUnitId: string | null): Promise<LedgerLocationRow> {
    try {
      const location = await this.repository.defaultSalesLocation(tx, scope, actorId, businessUnitId);
      if (!location) throw new InventoryLedgerError('INVENTORY_DEFAULT_LOCATION_MISSING', undefined, { businessUnitId });
      return location;
    } catch (error) {
      throw this.repository.translateError(error);
    }
  }

  async available(tx: Tx, scope: InventoryScope, items: Array<{ productId: string; locationId: string; lotId: string | null }>): Promise<Map<string, number>> {
    const pairs = [...new Map(items.map((item) => [`${item.locationId}|${item.productId}`, { locationId: item.locationId.toLowerCase(), productId: item.productId.toLowerCase() }])).values()];
    const rows = await this.repository.readLocationBalances(tx, scope, pairs);
    const today = this.todayIn(await businessTimeZoneOf(this.repository, tx, scope));
    const result = new Map<string, number>();
    for (const item of items) {
      const location = item.locationId.toLowerCase();
      const product = item.productId.toLowerCase();
      const lot = item.lotId?.toLowerCase() ?? null;
      const candidates = rows.filter((row) => row.locationId === location && row.productId === product
        && (lot === null ? (row.lotId === null || !isExpired(row.lotExpiresOn, today)) : row.lotId === lot));
      const available = candidates.reduce((sum, row) => sum + Math.max(0, row.onHandMilli - row.reservedMilli - row.blockedMilli), 0);
      result.set(availabilityKey(item.productId, item.locationId, item.lotId), available);
    }
    return result;
  }

  /** O dia de negócio de agora no fuso da empresa (ou o dia fixo do teste). */
  private todayIn(timeZone: string): string {
    return this.deps.today?.() ?? businessToday(this.now(), timeZone);
  }

  async position(tx: Tx, scope: InventoryScope, productId: string): Promise<StockPosition & { costUnknown: boolean }> {
    const row = await this.repository.readCompanyStock(tx, scope, productId.toLowerCase());
    return row ? { qtyMilli: row.qtyMilli, valueCents: row.valueCents, costUnknown: row.costUnknown } : { qtyMilli: 0, valueCents: 0, costUnknown: false };
  }

  private async postInside(tx: Tx, scope: InventoryScope, actorId: string, requests: StockMovementRequest[], options: PostOptions<Tx>): Promise<PostedMovement[]> {
    if (!Array.isArray(requests) || requests.length === 0) {
      // Junção O3 (auditoria F5-O2): kit cujos componentes TODOS arredondaram para 0,000 não gera linha física, mas a trilha
      // do componente zerado é gravada mesmo assim (na transação recebida).
      await this.recordRoundedToZero(tx, options);
      return [];
    }
    if (typeof actorId !== 'string' || actorId.trim() === '' || actorId.length > 200) {
      throw new InventoryLedgerError('INVENTORY_REQUEST_INVALID', 'Quem faz o movimento: informe o usuário (1 a 200 caracteres).');
    }
    const items = requests.map(normalize);
    const keys = new Set<string>();
    for (const item of items) {
      if (keys.has(item.effectKey)) throw invalid(item.index, `a chave de efeito ${item.effectKey} se repete nesta operação.`);
      keys.add(item.effectKey);
    }

    /* ---- 0. leituras (sem trava): fuso da empresa, catálogo (relido sob a T3 — JUNCAO-O11), depósitos, lotes e originais ---- */
    const timeZone = await businessTimeZoneOf(this.repository, tx, scope);
    const products = await this.repository.loadProducts(tx, scope, items.map((item) => item.productId));
    for (const item of items) {
      const product = products.get(item.productId);
      if (!product) throw new InventoryLedgerError('INVENTORY_PRODUCT_NOT_FOUND', undefined, { productId: item.productId, requestIndex: item.index });
      if (product.type !== 'produto') throw new InventoryLedgerError('INVENTORY_PRODUCT_NOT_STOCKABLE', undefined, { productId: item.productId, requestIndex: item.index });
    }
    const knownLocations = await this.repository.loadLocations(tx, scope, items.map((item) => item.locationId));
    for (const item of items) {
      if (!knownLocations.has(item.locationId)) throw new InventoryLedgerError('INVENTORY_LOCATION_NOT_FOUND', undefined, { locationId: item.locationId, requestIndex: item.index });
    }
    const explicitLots = await this.repository.loadLots(tx, scope, items.flatMap((item) => (item.lotId ? [item.lotId] : [])));
    const originals = await this.repository.loadMovements(tx, scope, items.flatMap((item) => [item.reversesMovementId, item.returnsMovementId].filter((id): id is string => id !== null)));
    const pairOf = new Map<number, number>();
    for (const item of items) this.checkItem(item, products.get(item.productId)!, explicitLots, originals, items, pairOf);

    /* ---- T2: reservas do próprio dono e lotes novos ---- */
    const owners = [...new Map(items.flatMap((item) => (item.reservation ? [[ownerKey(item.reservation), item.reservation] as const] : []))).values()];
    if (owners.length !== items.filter((item) => item.reservation).length) throw invalid(0, 'a mesma reserva aparece em dois pedidos.');
    const reservations = new Map((await this.repository.lockReservations(tx, scope, owners)).map((row) => [ownerKey({ kind: row.ownerKind, id: row.ownerId, lineId: row.ownerLineId }), row]));
    const reservationOf = new Map<number, LedgerReservationRow>();
    for (const item of items) {
      if (!item.reservation) continue;
      const reservation = reservations.get(ownerKey(item.reservation));
      if (!reservation) throw new InventoryLedgerError('INVENTORY_RESERVATION_NOT_FOUND', undefined, { owner: item.reservation, requestIndex: item.index });
      if (reservation.locationId !== item.locationId || reservation.productId !== item.productId || (item.lotId !== null && item.lotId !== reservation.lotId)) {
        throw new InventoryLedgerError('INVENTORY_RESERVATION_MISMATCH', undefined, { reservationId: reservation.id, requestIndex: item.index });
      }
      reservationOf.set(item.index, reservation);
    }
    const newLots = await upsertNewLots(this.repository, tx, scope, actorId, items.flatMap((item) => (item.newLot ? [item.newLot] : [])));
    const lots = new Map<string, LedgerLotRow>([...explicitLots, ...[...newLots.values()].map((lot) => [lot.id, lot] as const)]);

    /* ---- depósitos citados, FOR SHARE (corrida com a desativação): depósito inativo não movimenta ---- */
    const locations = await this.repository.lockLocations(tx, scope, items.map((item) => item.locationId));
    for (const item of items) {
      const location = locations.get(item.locationId);
      if (!location) throw new InventoryLedgerError('INVENTORY_LOCATION_NOT_FOUND', undefined, { locationId: item.locationId, requestIndex: item.index });
      if (!location.active) {
        throw new InventoryLedgerError('INVENTORY_LOCATION_INACTIVE', `O depósito ${location.code} está desativado e não movimenta estoque. Ative o depósito ou escolha outro.`,
          { locationId: item.locationId, requestIndex: item.index });
      }
    }

    /* ---- lote fixo de cada pedido (ou FEFO) ---- */
    const fixedLot = new Map<number, string | null>();
    const fefo = new Set<number>();
    for (const item of items) {
      const product = products.get(item.productId)!;
      const original = originals.get(item.reversesMovementId ?? item.returnsMovementId ?? '');
      if (item.kind === 'transfer_in') continue;
      if (item.lotId) fixedLot.set(item.index, item.lotId);
      else if (item.newLot) fixedLot.set(item.index, newLots.get(lotKey(item.newLot.productId, item.newLot.code))!.id);
      else if (reservationOf.has(item.index)) fixedLot.set(item.index, reservationOf.get(item.index)!.lotId);
      else if (!product.tracksLots) fixedLot.set(item.index, null);
      else if (original && original.lotId) fixedLot.set(item.index, original.lotId);
      else if (item.direction === 'out') fefo.add(item.index);
      else throw new InventoryLedgerError('INVENTORY_LOT_REQUIRED', undefined, { productId: item.productId, requestIndex: item.index });
    }

    /* ---- T3 empresa → T4 unidade → T5 depósito × lote ---- */
    const companyRows = await this.repository.lockCompanyStock(tx, scope, actorId, [...new Set(items.map((item) => item.productId))].map((id) => products.get(id)!));
    // JUNCAO-O11 (risco da FIX-O11B, REQ-F5-023): as marcas de lote/validade lidas no passo 0 (sem trava) são RELIDAS com a T3
    // travada. A edição do cadastro trava o item FOR UPDATE e a T3 existente antes de conferir o saldo e gravar as marcas; a T3
    // que ainda não existe é criada aqui com a FK para o item (KEY SHARE implícito), que espera a edição. Ou este lançamento esperou
    // a edição terminar e a releitura (comando novo em READ COMMITTED) vê a marca nova — mudou → recusa 409
    // INVENTORY_CONCURRENT_UPDATE, nada gravado, e a nova tentativa segue a regra nova —, ou a edição espera este lançamento e
    // confere o saldo que ele gravou. Sem trava explícita no item (a 1ª versão, FOR KEY SHARE, deu impasse com C4/PDV/OS).
    const fresh = await this.repository.loadProducts(tx, scope, [...companyRows.keys()]);
    for (const productId of companyRows.keys()) {
      const before = products.get(productId);
      const now = fresh.get(productId);
      if (!before || !now || now.tracksLots !== before.tracksLots || now.tracksExpiry !== before.tracksExpiry || now.type !== before.type) {
        throw new InventoryLedgerError('INVENTORY_CONCURRENT_UPDATE', 'O controle de lote ou de validade do produto mudou durante o lançamento. Tente de novo: o lançamento segue a regra nova.', { productId });
      }
    }
    // Empresa = Σ depósitos (ADR-0007 §2.12 (1)), conferido com T3 travado: quem muda o saldo pelo razão trava T3 antes.
    // Divergência (gravação pelo caminho antigo depois da abertura) NÃO entra na corrente: o próximo movimento herdaria
    // valor/quantidade velhos e o custo médio sairia errado. Recusa e manda conferir (nada é gravado).
    const onHand = await this.repository.sumOnHandByProduct(tx, scope, [...companyRows.keys()]);
    for (const row of companyRows.values()) {
      if ((onHand.get(row.productId) ?? 0) !== row.qtyMilli) {
        throw new InventoryLedgerError('INVENTORY_LEDGER_INCONSISTENT', undefined, {
          productId: row.productId, companyQtyMilli: row.qtyMilli, locationsQtyMilli: onHand.get(row.productId) ?? 0,
        });
      }
    }
    const unitKeys = items.flatMap((item) => {
      const unit = locations.get(item.locationId)!.businessUnitId;
      return unit ? [{ businessUnitId: unit, productId: item.productId }] : [];
    });
    const unitRows = await this.repository.lockUnitBalances(tx, scope, actorId, unitKeys);
    const exact: LocationKey[] = [];
    const pairs: LocationPair[] = [];
    for (const item of items) {
      if (item.kind === 'transfer_in') continue;
      if (fefo.has(item.index)) pairs.push({ locationId: item.locationId, productId: item.productId });
      else exact.push({ locationId: item.locationId, productId: item.productId, lotId: fixedLot.get(item.index) ?? null });
    }
    const fefoSources = items.filter((item) => item.kind === 'transfer_in' && fefo.has(pairOf.get(item.index)!));
    const peeked = fefoSources.length > 0
      ? await this.repository.peekLocationBalances(tx, scope, fefoSources.map((item) => ({ locationId: items[pairOf.get(item.index)!]!.locationId, productId: item.productId })))
      : [];
    for (const item of items) {
      if (item.kind !== 'transfer_in') continue;
      const source = items[pairOf.get(item.index)!]!;
      if (fefo.has(source.index)) {
        pairs.push({ locationId: item.locationId, productId: item.productId });
        for (const row of peeked) {
          if (row.locationId === source.locationId && row.productId === item.productId && row.lotId !== null) exact.push({ locationId: item.locationId, productId: item.productId, lotId: row.lotId });
        }
      } else {
        exact.push({ locationId: item.locationId, productId: item.productId, lotId: fixedLot.get(source.index) ?? null });
      }
    }
    const balances = new Map<string, BalanceState>((await this.repository.lockLocationBalances(tx, scope, actorId, exact, pairs))
      .map((row) => [balanceKey(row.locationId, row.productId, row.lotId), { row, onHand: row.onHandMilli, reserved: row.reservedMilli, blocked: row.blockedMilli }]));
    for (const row of [...balances.values()].map((state) => state.row)) if (row.lotId && !lots.has(row.lotId)) lots.set(row.lotId, { id: row.lotId, productId: row.productId, code: row.lotCode ?? '', expiresOn: row.lotExpiresOn, manufacturedOn: null, supplierPartyId: null });

    /* ---- idempotência (depois das travas) ---- */
    const stored = await this.repository.findMovementsByEffectKeys(tx, scope, items.map((item) => item.effectKey));
    const storedByKey = new Map<string, StoredMovementRow[]>();
    for (const row of stored) {
      const base = effectBase(row.effectKey ?? '');
      storedByKey.set(base, [...(storedByKey.get(base) ?? []), row]);
    }
    for (const item of items) {
      const rows = storedByKey.get(item.effectKey);
      if (rows && rows.some((row) => row.fingerprint !== item.fingerprint)) {
        throw new InventoryLedgerError('INVENTORY_IDEMPOTENCY_CONFLICT', undefined, { effectKey: item.effectKey, requestIndex: item.index });
      }
    }

    /* ---- já devolvido (depois das travas) ---- */
    const returned = await this.repository.returnedTotals(tx, scope, [...originals.keys()]);
    const company = new Map<string, CompanyState>([...companyRows.values()].map((row: CompanyStockRow) => [row.productId, {
      qty: row.qtyMilli, value: row.valueCents, costUnknown: row.costUnknown, min: row.minStockMilli,
    }]));
    const units = new Map<string, number>([...unitRows.values()].map((row) => [`${row.businessUnitId}|${row.productId}`, row.qtyMilli]));
    const posted = new Map<number, PostedMovement[]>();
    const portionsOf = new Map<number, Portion[]>();
    const productionValue = new Map<string, number>();
    // O fuso foi lido antes das travas; o relógio é o de agora (quem esperou uma trava até depois da meia-noite já está no dia novo).
    const today = this.todayIn(timeZone);

    /* ---- aplica, na ordem dos pedidos ---- */
    for (const item of items) {
      const product = products.get(item.productId)!;
      const location = locations.get(item.locationId)!;
      const replay = storedByKey.get(item.effectKey);
      if (replay) {
        const ordered = [...replay].sort((left, right) => effectSuffix(left.effectKey ?? '') - effectSuffix(right.effectKey ?? ''));
        posted.set(item.index, ordered.map((row) => ({
          id: row.id, kind: row.kind, productId: row.productId, locationId: row.locationId ?? item.locationId, lotId: row.lotId,
          qtyMilli: Math.abs(row.qtyMilli), valueCents: Math.abs(row.valueCents), costDifferenceCents: 0,
          resulting: {
            companyQtyMilli: row.resultingStockMilli, companyValueCents: row.resultingValueCents ?? 0,
            locationOnHandMilli: balances.get(balanceKey(row.locationId ?? item.locationId, row.productId, row.lotId))?.onHand ?? 0,
          },
          replayed: true, lowStock: false, requestIndex: item.index, effectKey: row.effectKey ?? item.effectKey,
        })));
        portionsOf.set(item.index, ordered.map((row) => ({ lotId: row.lotId, qtyMilli: Math.abs(row.qtyMilli), valueCents: Math.abs(row.valueCents) })));
        if (item.kind === 'production_consume') this.addProduction(productionValue, item.origin, ordered.reduce((sum, row) => sum + Math.abs(row.valueCents), 0));
        continue;
      }
      const context = { tx, scope, actorId, item, product, location, company, units, balances, lots, today };
      const results: PostedMovement[] = [];
      const original = originals.get(item.reversesMovementId ?? item.returnsMovementId ?? '') ?? null;
      const totals = original ? (returned.get(original.id) ?? { qtyMilli: 0, valueCents: 0, reversed: false }) : null;

      if (INBOUND_KINDS.has(item.kind)) {
        const value = item.kind === 'production_output'
          ? (productionValue.get(`${item.origin.kind}|${item.origin.id}`) ?? 0) + (item.valueCents ?? 0)
          : item.valueCents ?? 0;
        results.push(await this.applyIn(context, fixedLot.get(item.index) ?? null, item.qtyMilli, value, value > 0 ? 'known' : 'unknown', null, null, item.effectKey));
      } else if (item.kind === 'transfer_in') {
        const sourcePortions = portionsOf.get(pairOf.get(item.index)!) ?? [];
        if (item.lotId !== null && sourcePortions.some((portion) => portion.lotId !== item.lotId)) throw invalid(item.index, 'a entrada da transferência recebe os lotes que saíram; envie sem lote ou com o lote da saída.');
        for (const [position, portion] of sourcePortions.entries()) {
          if (!balances.has(balanceKey(item.locationId, item.productId, portion.lotId))) {
            throw new InventoryLedgerError('INVENTORY_CONCURRENT_UPDATE', 'Um lote novo entrou no depósito de origem durante a transferência. Tente de novo.');
          }
          const key = sourcePortions.length > 1 ? `${item.effectKey}#${position + 1}` : item.effectKey;
          results.push(await this.applyIn(context, portion.lotId, portion.qtyMilli, portion.valueCents, 'keep', null, null, key));
        }
      } else if (RETURN_OF[item.kind] !== undefined) {
        results.push(await this.applyReturn(context, original!, totals!, fixedLot.get(item.index) ?? null));
      } else if (item.kind === 'purchase_return') {
        const desired = math(() => proportionalValue(Math.abs(original!.valueCents), Math.abs(original!.qtyMilli), item.qtyMilli, totals!.qtyMilli, totals!.valueCents));
        const result = await this.applyOut(context, fixedLot.get(item.index) ?? null, item.qtyMilli, { mode: 'valued', desired }, null, { returned: original!.id }, item.effectKey);
        totals!.qtyMilli += item.qtyMilli;
        totals!.valueCents += result.valueCents;
        returned.set(original!.id, totals!);
        results.push(result);
      } else if (item.kind === 'adjustment' && original) {
        if (totals!.reversed) throw new InventoryLedgerError('INVENTORY_MOVEMENT_ALREADY_REVERSED', undefined, { movementId: original.id });
        const quantity = Math.abs(original.qtyMilli);
        if (original.qtyMilli < 0) {
          results.push(await this.applyIn(context, fixedLot.get(item.index) ?? null, quantity, Math.abs(original.valueCents), 'keep', { reverses: original.id }, null, item.effectKey));
        } else {
          results.push(await this.applyOut(context, fixedLot.get(item.index) ?? null, quantity, { mode: 'valued', desired: Math.abs(original.valueCents) }, null, { reverses: original.id }, item.effectKey));
        }
        returned.set(original.id, { qtyMilli: quantity, valueCents: Math.abs(original.valueCents), reversed: true });
      } else if (item.kind === 'sale_output' && original) {
        if (totals!.reversed) throw new InventoryLedgerError('INVENTORY_MOVEMENT_ALREADY_REVERSED', undefined, { movementId: original.id });
        const valueCents = Math.abs(original.valueCents);
        results.push(await this.applyOut(context, fixedLot.get(item.index) ?? null, item.qtyMilli, { mode: 'valued', desired: valueCents }, null, { reverses: original.id }, item.effectKey));
        returned.set(original.id, { qtyMilli: item.qtyMilli, valueCents, reversed: true });
      } else if (TWO_WAY_KINDS.has(item.kind) && item.direction === 'in') {
        const state = company.get(item.productId)!;
        const reference = state.qty > 0 ? { qtyMilli: state.qty, valueCents: state.value } : await this.repository.lastNonZeroPosition(tx, scope, item.productId);
        const value = reference ? surplusValueCents(reference, item.qtyMilli) : 0;
        results.push(await this.applyIn(context, fixedLot.get(item.index) ?? null, item.qtyMilli, value, reference ? 'keep' : 'unknown', null, null, item.effectKey));
      } else {
        // Saída pelo custo médio (venda, PDV, OS, produção, transferência, saída manual, falta de ajuste).
        const reservation = reservationOf.get(item.index) ?? null;
        if (fefo.has(item.index)) {
          const candidates = [...balances.values()]
            .filter((state) => state.row.locationId === item.locationId && state.row.productId === item.productId && state.row.lotId !== null)
            .map((state) => ({ lotId: state.row.lotId!, lotCode: state.row.lotCode, expiresOn: state.row.lotExpiresOn, availableQtyMilli: state.onHand - state.reserved - state.blocked }));
          const picks = this.fefoPicks(candidates, item, product, location, today);
          for (const [position, pick] of picks.entries()) {
            const key = picks.length > 1 ? `${item.effectKey}#${position + 1}` : item.effectKey;
            results.push(await this.applyOut(context, pick.lotId, pick.qtyMilli, { mode: 'average' }, null, null, key));
          }
        } else {
          results.push(await this.applyOut(context, fixedLot.get(item.index) ?? null, item.qtyMilli, { mode: 'average' }, reservation, null, item.effectKey));
        }
      }
      posted.set(item.index, results);
      portionsOf.set(item.index, results.map((result) => ({ lotId: result.lotId, qtyMilli: result.qtyMilli, valueCents: result.valueCents })));
      if (item.kind === 'production_consume') this.addProduction(productionValue, item.origin, results.reduce((sum, result) => sum + result.valueCents, 0));
    }

    /* ---- T7: fato contábil por operação e trilha dos componentes zerados ---- */
    const all = items.flatMap((item) => posted.get(item.index) ?? []);
    const groups = new Map<string, { origin: { kind: string; id: string }; movements: PostedMovement[] }>();
    for (const item of items) {
      const fresh = (posted.get(item.index) ?? []).filter((movement) => !movement.replayed);
      if (fresh.length === 0) continue;
      const key = `${item.origin.kind}|${item.origin.id}`;
      const group = groups.get(key) ?? { origin: { kind: item.origin.kind, id: item.origin.id }, movements: [] };
      group.movements.push(...fresh);
      groups.set(key, group);
    }
    for (const group of groups.values()) await this.accounting.record(tx, scope, group.movements, group.origin);
    await this.recordRoundedToZero(tx, options);
    return all;
  }

  /** Trilha `inventory.component.rounded_to_zero` (ADR-0007 §2.2), na transação recebida; sem escritor de trilha, nada. */
  private async recordRoundedToZero(tx: Tx, options: PostOptions<Tx>): Promise<void> {
    if (!options.audit || !options.roundedToZero?.length) return;
    for (const component of options.roundedToZero) {
      await options.audit({
        action: 'inventory.component.rounded_to_zero',
        resource: 'inventory_stock_movements',
        recordId: `${component.origin.kind}:${component.origin.id}:${component.componentProductId}`,
        summary: `Componente do kit arredondou para 0,000 (quantidade exata ${component.exactQuantity}); nada saiu do estoque.`,
        after: {
          kitProductId: component.kitProductId, componentProductId: component.componentProductId, qtyMilli: component.qtyMilli, factor4: component.factor4,
          exactQuantity: component.exactQuantity, origin: component.origin,
        },
      }, tx);
    }
  }

  /** Regras por pedido que dependem do catálogo e das originais (antes de qualquer trava). */
  private checkItem(
    item: Normalized,
    product: LedgerProductRow,
    explicitLots: Map<string, LedgerLotRow>,
    originals: Map<string, StoredMovementRow>,
    items: Normalized[],
    pairOf: Map<number, number>,
  ): void {
    if (item.lotId) {
      const lot = explicitLots.get(item.lotId);
      if (!lot || lot.productId !== item.productId) throw new InventoryLedgerError('INVENTORY_LOT_NOT_FOUND', undefined, { lotId: item.lotId, requestIndex: item.index });
      if (!product.tracksLots) throw new InventoryLedgerError('INVENTORY_LOT_NOT_TRACKED', undefined, { productId: item.productId, requestIndex: item.index });
    }
    if (item.newLot) {
      if (!product.tracksLots) throw new InventoryLedgerError('INVENTORY_LOT_NOT_TRACKED', undefined, { productId: item.productId, requestIndex: item.index });
      if (product.tracksExpiry && item.newLot.expiresOn === null) throw new InventoryLedgerError('INVENTORY_LOT_EXPIRY_REQUIRED', undefined, { requestIndex: item.index });
    }
    const originalId = item.reversesMovementId ?? item.returnsMovementId;
    if (originalId) {
      const original = originals.get(originalId);
      if (!original) throw new InventoryLedgerError('INVENTORY_MOVEMENT_NOT_FOUND', undefined, { movementId: originalId, requestIndex: item.index });
      if (original.productId !== item.productId) throw invalid(item.index, 'o movimento original é de outro produto.');
      // PEND-328: a volta de uma devolução do cliente é desfeita quando a nota dela é cancelada, inteira e pela mesma venda.
      const undoesReturn = item.kind === 'sale_output' && original.kind === 'sale_reversal' && original.returnedMovementId !== null
        && item.origin.kind === original.originKind && item.origin.id === original.originId;
      if (undoesReturn && item.qtyMilli !== Math.abs(original.qtyMilli)) throw invalid(item.index, 'o estorno da devolução tira a quantidade inteira que voltou.');
      if (!undoesReturn && (original.reversesMovementId !== null || original.returnedMovementId !== null)) {
        throw new InventoryLedgerError('INVENTORY_MOVEMENT_NOT_REVERSIBLE', 'Estorno ou devolução não se estorna nem se devolve. Para refazer, lance um movimento novo.', { movementId: original.id });
      }
      const expected = RETURN_OF[item.kind];
      const legacy = original.locationId === null;
      const allowed = undoesReturn || (expected !== undefined
        ? original.kind === expected && (!legacy || (item.reversesMovementId !== null && item.kind === 'pos_reversal'))
        : item.kind === 'purchase_return'
          ? original.kind === 'purchase_receipt' && !legacy
          : item.kind === 'adjustment' && !legacy && (MANUALLY_REVERSIBLE_KINDS.has(original.kind)
            || (DOCUMENT_REVERSIBLE_KINDS.has(original.kind) && item.reversesMovementId !== null
              && item.origin.kind === original.originKind && item.origin.id === original.originId)));
      if (!allowed) throw new InventoryLedgerError('INVENTORY_MOVEMENT_NOT_REVERSIBLE', undefined, { movementId: original.id, kind: original.kind, requestIndex: item.index });
      // Junção O3 (auditoria F5-O2): o estorno total volta para o MESMO depósito e o MESMO lote da original (o valor exato da
      // saída só faz sentido no saldo de onde ela saiu). Legado sem depósito (antes da abertura) segue a regra antiga.
      if (item.reversesMovementId !== null && !legacy) {
        if (item.locationId !== original.locationId) {
          throw invalid(item.index, 'o estorno volta para o mesmo depósito do movimento original. Envie o depósito da original ou lance uma transferência depois.');
        }
        if (item.lotId !== null && item.lotId !== original.lotId) {
          throw invalid(item.index, 'o estorno volta para o mesmo lote do movimento original. Envie o lote da original ou deixe sem lote.');
        }
      }
      if (item.reversesMovementId !== null && RETURN_OF[item.kind] !== undefined && item.qtyMilli > Math.abs(original.qtyMilli)) {
        throw invalid(item.index, `o estorno pede ${formatQuantityBR(item.qtyMilli)}, mais que a saída original (${formatQuantityBR(Math.abs(original.qtyMilli))}).`);
      }
    }
    if (item.kind === 'transfer_in') {
      const source = items.find((candidate) => candidate.index < item.index && candidate.kind === 'transfer_out' && candidate.productId === item.productId
        && candidate.origin.kind === item.origin.kind && candidate.origin.id === item.origin.id && candidate.origin.lineId === item.origin.lineId
        && ![...pairOf.values()].includes(candidate.index));
      if (!source || item.origin.lineId === null) throw new InventoryLedgerError('INVENTORY_TRANSFER_UNPAIRED', undefined, { requestIndex: item.index });
      if (source.qtyMilli !== item.qtyMilli) throw invalid(item.index, 'a entrada da transferência tem de ter a mesma quantidade da saída pareada.');
      if (source.locationId === item.locationId) throw invalid(item.index, 'a transferência precisa de depósitos diferentes na saída e na entrada.');
      pairOf.set(item.index, source.index);
    }
    if (item.kind === 'production_output') {
      const lateConsume = items.find((candidate) => candidate.index > item.index && candidate.kind === 'production_consume'
        && candidate.origin.kind === item.origin.kind && candidate.origin.id === item.origin.id);
      if (lateConsume) throw invalid(item.index, 'o acabado vem depois de todos os consumos da mesma produção.');
    }
  }

  private fefoPicks(candidates: Parameters<typeof pickFefo>[0], item: Normalized, product: LedgerProductRow, location: LedgerLocationRow, today: string) {
    try {
      return pickFefo(candidates, item.qtyMilli, today, { allowExpired: !SALE_LIKE_KINDS.has(item.kind) });
    } catch (error) {
      if (error instanceof InventoryLedgerError && error.code === 'INVENTORY_INSUFFICIENT_STOCK') {
        throw insufficient(product, location, null, Number(error.details?.availableQtyMilli ?? 0), item.qtyMilli);
      }
      if (error instanceof InventoryLedgerError) {
        throw new InventoryLedgerError(error.code, error.message, { ...error.details, productId: item.productId, locationId: item.locationId });
      }
      throw error;
    }
  }

  private addProduction(target: Map<string, number>, origin: { kind: string; id: string }, value: number): void {
    const key = `${origin.kind}|${origin.id}`;
    target.set(key, (target.get(key) ?? 0) + value);
  }

  private async applyReturn(context: ApplyContext<Tx>, original: StoredMovementRow, totals: ReturnedTotals, lotId: string | null): Promise<PostedMovement> {
    const { item } = context;
    if (item.reversesMovementId) {
      if (totals.reversed) throw new InventoryLedgerError('INVENTORY_MOVEMENT_ALREADY_REVERSED', undefined, { movementId: original.id });
      const remaining = Math.abs(original.qtyMilli) - totals.qtyMilli;
      if (remaining <= 0) throw new InventoryLedgerError('INVENTORY_MOVEMENT_FULLY_RETURNED', undefined, { movementId: original.id });
      let value: number;
      let cost: CostMode = 'keep';
      if (original.locationId === null) {
        // Venda do PDV gravada antes da abertura (legado, sem valor): volta pelo custo médio atual (regra da sobra).
        const state = context.company.get(item.productId)!;
        const reference = state.qty > 0 ? { qtyMilli: state.qty, valueCents: state.value } : await this.repository.lastNonZeroPosition(context.tx, context.scope, item.productId);
        value = reference ? surplusValueCents(reference, remaining) : 0;
        cost = reference ? 'keep' : 'unknown';
      } else {
        value = Math.abs(original.valueCents) - totals.valueCents;
      }
      const result = await this.applyIn(context, lotId, remaining, value, cost, { reverses: original.id }, null, item.effectKey);
      totals.reversed = true;
      totals.qtyMilli += remaining;
      totals.valueCents += value;
      return result;
    }
    if (totals.reversed) throw new InventoryLedgerError('INVENTORY_MOVEMENT_FULLY_RETURNED', undefined, { movementId: original.id });
    const value = math(() => proportionalValue(Math.abs(original.valueCents), Math.abs(original.qtyMilli), item.qtyMilli, totals.qtyMilli, totals.valueCents));
    const result = await this.applyIn(context, lotId, item.qtyMilli, value, 'keep', { returned: original.id }, null, item.effectKey);
    totals.qtyMilli += item.qtyMilli;
    totals.valueCents += value;
    return result;
  }

  private async applyIn(
    context: ApplyContext<Tx>,
    lotId: string | null,
    qtyMilli: number,
    valueCents: number,
    cost: CostMode,
    link: { reverses?: string; returned?: string } | null,
    _reservation: null,
    effectKey: string,
  ): Promise<PostedMovement> {
    const { item, location } = context;
    const balance = this.balanceOf(context, lotId);
    const state = context.company.get(item.productId)!;
    const before = { qtyMilli: state.qty, valueCents: state.value };
    const next = math(() => applyEntry(before, qtyMilli, valueCents));
    const unitKey = location.businessUnitId ? `${location.businessUnitId}|${item.productId}` : null;
    const unitBefore = unitKey ? context.units.get(unitKey)! : null;
    const unitAfter = unitBefore === null ? null : unitBefore + qtyMilli;
    const costUnknown = cost === 'known' ? false : cost === 'unknown' ? true : state.costUnknown;
    balance.onHand += qtyMilli;
    await this.write(context, {
      lotId, signedQty: qtyMilli, signedValue: valueCents, before, after: next, unitBefore, unitAfter, costUnknown, link, effectKey, balance,
    });
    return this.result(context, lotId, qtyMilli, valueCents, 0, next, balance, false, effectKey);
  }

  private async applyOut(
    context: ApplyContext<Tx>,
    lotId: string | null,
    qtyMilli: number,
    valuation: { mode: 'average' } | { mode: 'valued'; desired: number },
    reservation: LedgerReservationRow | null,
    link: { reverses?: string; returned?: string } | null,
    effectKey: string,
  ): Promise<PostedMovement> {
    const { item, product, location } = context;
    const balance = this.balanceOf(context, lotId);
    const reservedAfter = reservation ? balance.reserved - reservation.qtyMilli : balance.reserved;
    if (reservedAfter < 0) throw new InventoryLedgerError('INVENTORY_LEDGER_INCONSISTENT', undefined, { reservationId: reservation?.id });
    const available = balance.onHand - reservedAfter - balance.blocked;
    if (available < qtyMilli) throw insufficient(product, location, lotId, Math.max(0, available), qtyMilli);
    // Estorno de devolução tira do lote em que a mercadoria entrou, mesmo vencido: nada está sendo vendido.
    if (lotId && !link?.reverses && EXPIRED_REFUSED_KINDS.has(item.kind) && isExpired(context.lots.get(lotId)?.expiresOn ?? null, context.today)) {
      throw new InventoryLedgerError('INVENTORY_LOT_EXPIRED', undefined, { productId: item.productId, locationId: item.locationId, lotId });
    }
    const state = context.company.get(item.productId)!;
    const before = { qtyMilli: state.qty, valueCents: state.value };
    if (before.qtyMilli < qtyMilli) throw new InventoryLedgerError('INVENTORY_LEDGER_INCONSISTENT', undefined, { productId: item.productId });
    const outcome = valuation.mode === 'average'
      ? { ...math(() => applyOutflow(before, qtyMilli)), costDifferenceCents: 0 }
      : math(() => applyValuedOutflow(before, qtyMilli, valuation.desired));
    const unitKey = location.businessUnitId ? `${location.businessUnitId}|${item.productId}` : null;
    const unitBefore = unitKey ? context.units.get(unitKey)! : null;
    if (unitBefore !== null && unitBefore < qtyMilli) throw new InventoryLedgerError('INVENTORY_LEDGER_INCONSISTENT', undefined, { productId: item.productId, businessUnitId: location.businessUnitId });
    const unitAfter = unitBefore === null ? null : unitBefore - qtyMilli;
    if (reservation) await this.repository.markReservationConsumed(context.tx, context.scope, context.actorId, reservation.id);
    balance.reserved = reservedAfter;
    balance.onHand -= qtyMilli;
    await this.write(context, {
      lotId, signedQty: -qtyMilli, signedValue: outcome.valueCents === 0 ? 0 : -outcome.valueCents, before, after: outcome.pos, unitBefore, unitAfter, costUnknown: state.costUnknown, link, effectKey, balance,
    });
    const lowStock = state.min !== null && before.qtyMilli > state.min && outcome.pos.qtyMilli <= state.min;
    return this.result(context, lotId, qtyMilli, outcome.valueCents, outcome.costDifferenceCents, outcome.pos, balance, lowStock, effectKey);
  }

  private balanceOf(context: ApplyContext<Tx>, lotId: string | null): BalanceState {
    const balance = context.balances.get(balanceKey(context.item.locationId, context.item.productId, lotId));
    if (!balance) throw new InventoryLedgerError('INVENTORY_LEDGER_INCONSISTENT', 'A linha de saldo do depósito não foi travada antes de aplicar. Nada foi gravado; acione o suporte.');
    return balance;
  }

  private async write(context: ApplyContext<Tx>, change: {
    lotId: string | null; signedQty: number; signedValue: number; before: StockPosition; after: StockPosition; unitBefore: number | null; unitAfter: number | null;
    costUnknown: boolean; link: { reverses?: string; returned?: string } | null; effectKey: string; balance: BalanceState;
  }): Promise<void> {
    const { tx, scope, actorId, item, location } = context;
    // Um UPDATE da empresa por movimento: previous/resulting encadeiam e o gatilho adiado confere cada passo.
    await this.repository.updateLocationBalance(tx, scope, actorId, change.balance.row.id, change.balance.onHand, change.balance.reserved);
    if (location.businessUnitId && change.unitAfter !== null) {
      await this.repository.updateUnitBalance(tx, scope, actorId, location.businessUnitId, item.productId, change.unitAfter);
      context.units.set(`${location.businessUnitId}|${item.productId}`, change.unitAfter);
    }
    const inserted = await this.repository.insertMovement(tx, scope, {
      kind: item.kind,
      productId: item.productId,
      locationId: item.locationId,
      lotId: change.lotId,
      businessUnitId: location.businessUnitId,
      qtyMilli: change.signedQty,
      valueCents: change.signedValue,
      previousStockMilli: change.before.qtyMilli,
      resultingStockMilli: change.after.qtyMilli,
      previousValueCents: change.before.valueCents,
      resultingValueCents: change.after.valueCents,
      previousUnitMilli: change.unitBefore,
      resultingUnitMilli: change.unitAfter,
      originKind: item.origin.kind,
      originId: item.origin.id,
      originLineId: item.origin.lineId,
      reversesMovementId: change.link?.reverses ?? null,
      returnedMovementId: change.link?.returned ?? null,
      effectKey: change.effectKey,
      fingerprint: item.fingerprint,
      reason: item.reason,
      actorId,
      saleId: item.posSaleId,
    });
    context.lastInsertedId = inserted.id;
    await this.repository.updateCompanyStock(tx, scope, actorId, item.productId, change.after, change.costUnknown);
    context.company.set(item.productId, { ...context.company.get(item.productId)!, qty: change.after.qtyMilli, value: change.after.valueCents, costUnknown: change.costUnknown });
  }

  private result(context: ApplyContext<Tx>, lotId: string | null, qtyMilli: number, valueCents: number, costDifferenceCents: number, after: StockPosition,
    balance: BalanceState, lowStock: boolean, effectKey: string): PostedMovement {
    return {
      id: context.lastInsertedId!,
      kind: context.item.kind,
      productId: context.item.productId,
      locationId: context.item.locationId,
      lotId,
      qtyMilli,
      valueCents,
      costDifferenceCents,
      resulting: { companyQtyMilli: after.qtyMilli, companyValueCents: after.valueCents, locationOnHandMilli: balance.onHand },
      replayed: false,
      lowStock,
      requestIndex: context.item.index,
      effectKey,
    };
  }
}

type CostMode = 'known' | 'unknown' | 'keep';

type ApplyContext<Tx> = {
  tx: Tx;
  scope: InventoryScope;
  actorId: string;
  item: Normalized;
  product: LedgerProductRow;
  location: LedgerLocationRow;
  company: Map<string, CompanyState>;
  units: Map<string, number>;
  balances: Map<string, BalanceState>;
  lots: Map<string, LedgerLotRow>;
  today: string;
  lastInsertedId?: string;
};

/** 409 INVENTORY_INSUFFICIENT_STOCK com o disponível e a próxima ação (ADR-0007 §2.11). */
function insufficient(product: LedgerProductRow, location: LedgerLocationRow, lotId: string | null, availableQtyMilli: number, requestedQtyMilli: number): InventoryLedgerError {
  return new InventoryLedgerError(
    'INVENTORY_INSUFFICIENT_STOCK',
    `Estoque insuficiente de ${product.name} no depósito ${location.code}: disponível ${formatQuantityBR(availableQtyMilli)}, pedido ${formatQuantityBR(requestedQtyMilli)}. Lance uma entrada, transfira de outro depósito ou reduza a quantidade.`,
    { productId: product.productId, locationId: location.id, lotId, availableQtyMilli, requestedQtyMilli },
  );
}
