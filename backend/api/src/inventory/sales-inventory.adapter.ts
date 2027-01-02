/**
 * F5-B8 (ADR-0007 §2.5 (1), §2.7, §2.8, §2.9 T1): a venda da tela de Vendas movimenta o estoque. Adaptador REAL da porta
 * `InventoryPort` de Vendas (`sales/sales.ports.ts`), que até aqui era o `NoopInventoryPort`. Vendas não muda: a porta já é
 * chamada DENTRO da transação da venda (`SalesService.confirmSale` / `cancel`), com a venda, o crédito e a numeração travados
 * pela F2 (= T1). O adaptador usa essa MESMA transação (nunca abre conexão) e não trava nada além do que o `post` do razão
 * trava (T2 → T5); não toca a venda.
 *
 *   onSaleConfirmed(tx, venda)  → origem `pdv` (o PDV já baixou: espelho da `PosSalesBridge`, risco 1 do plano) é
 *       IGNORADA (a `ordem_servico` entra na lista com a E4; origem que Vendas não conhece → 422). Nas outras: serviço não mexe; kit vira os componentes
 *       (fator de 4 casas, NBR 5891 por componente, `expandKitComponents` da B2; componente que é serviço fica de fora;
 *       componente que arredonda para 0,000 não sai e grava a trilha `inventory.component.rounded_to_zero`); cada produto
 *       sai como `sale_output` do depósito padrão de venda (Vendas não tem unidade de negócio → o da empresa,
 *       `resolveDefaultSalesLocation`), pelo custo médio que o RAZÃO calcula (quem chama nunca manda valor), com
 *       `effectKey = sale-output:<venda>:<linha>[:<componente>]`. Venda faturada de um pedido com reserva: a reserva do
 *       pedido é consumida pelo PRÓPRIO `post` (`consumeReservation`, ADR-0007 §2.8 (c2)) — produto com lote: uma saída por
 *       reserva (lote da reserva) até a quantidade da linha e o resto por FEFO no `post`; a que sobrar é liberada DEPOIS
 *       do `post`. Sem saldo → 409 INVENTORY_INSUFFICIENT_STOCK com o produto e o disponível: o erro sobe e a transação da
 *       venda desfaz TUDO (venda, número, recebíveis, comissão) — nunca saldo negativo, nunca baixa parcial.
 *   onSaleCancelled(tx, vendaId) → cada `sale_output` da venda volta como `sale_reversal` pelo valor EXATO da saída
 *       (`reversesMovementId`; se houve devolução parcial, só o que falta — o razão calcula), uma vez só (estornada ou
 *       devolvida por inteiro: pula). Depois do `post`, libera reserva cujo dono é a própria venda (a do PEDIDO não é tocada).
 *   reserveForOrder(tx, pedido)  → com `inventory_settings.reserve_on_sales_order` ligado, reserva no depósito padrão cada
 *       produto do pedido aberto (dono `venda`, id do pedido, linha) pela porta de reservas da F5-B4. FIX-F5-O3 (M3): produto
 *       com lote reserva por lote — os lotes não vencidos com disponível, na ordem FEFO (a mesma regra do razão), repartindo
 *       a linha em uma reserva por lote (linha do dono `<linha>:lote:<id do lote>`, estável na repetição); sem disponível
 *       bastante → 409 INVENTORY_INSUFFICIENT_STOCK (ou INVENTORY_LOT_EXPIRED) e nada é reservado. FIX-F5-O3b: linhas do
 *       mesmo produto descontam o que as anteriores levam de cada lote (R2); repetição com outra quantidade → 409
 *       INVENTORY_RESERVATION_CONFLICT (R2); a reserva por lote expira no fim do dia da validade do lote (porta da B4, R1) e,
 *       vencida, não é consumida na venda (a baixa cai no FEFO). FIX-F5-O3c (B5): repetição depois de parte das reservas por
 *       lote da linha expirar repõe só o que expirou (FEFO, linha do dono nova se o lote já tem a ativa), sem 409. Vendas chama
 *       na criação do pedido (junção da E4, atrás da configuração).
 *   releaseForOrder(tx, pedidoId, motivo) → libera as reservas do pedido (cancelamento do pedido; junção da E4).
 *
 * Idempotência: a venda é criada uma vez só (id derivado da chave); se a porta for chamada de novo para a mesma venda e as
 * saídas já existem, nada é gravado de novo. O índice único de `effect_key` do caminho novo é a rede de segurança.
 */
import { sql } from 'drizzle-orm';

import { businessToday } from '../../../shared/src/business-date.js';
import { InventoryMathError, numericToQtyMilli, parseQuantityMachine } from '../../../shared/src/quantity.js';
import { SALES_ORIGINS } from '../../../shared/src/sales.js';
import { businessTimeZoneOf, readCompanyTimeZone } from '../companies/business-time-zone.js';
import {
  InventoryLedgerError, PostgresStockLedgerRepository, StockLedgerService, expandKitComponents, isExpired, numericToFactor4, pickFefo,
} from './ledger/index.js';
import { InventoryHoldError } from './reservations/reservation.types.js';

import type { SalesDocument, SalesDocumentItem, SalesOrigin } from '../../../shared/src/sales.js';
import type { BusinessTimeZoneSource } from '../companies/business-time-zone.js';
import type { InventoryPort } from '../sales/sales.ports.js';
import type {
  InMemoryStockLedgerRepository, InventoryScope, LedgerAuditEvent, LedgerLocationRow, LedgerProductRow, LedgerSqlClient, PostedMovement,
  RoundedToZeroComponent, StockLedgerPort, StockLedgerRepository, StockMovementRequest,
} from './ledger/index.js';
import type { LedgerReservationRow, LocationBalanceRow, ReturnedTotals } from './ledger/stock-ledger.repository.js';

/**
 * Origens que NÃO baixam pela porta de Vendas: o PDV já baixou (espelho). FIX-F5-O3 (B4): só origens que Vendas conhece
 * (`SALES_ORIGINS`, teste estático). A da OS (`ordem_servico`, a OS consome as peças na E3) entra AQUI junto com a E4, que a
 * acrescenta a `SALES_ORIGINS` e ao CHECK de origem; até lá, documento com origem que Vendas não conhece é recusado pela porta
 * (`SALES_INVENTORY_ORIGIN_UNKNOWN`), nunca baixado em dobro nem ignorado calado.
 */
// F5-E4: `ordem_servico` entrou em SALES_ORIGINS e aqui (as peças da OS saíram no consumo da E3; faturar não baixa de novo).
export const SALES_INVENTORY_SKIPPED_ORIGINS: ReadonlySet<SalesOrigin> = new Set<SalesOrigin>(['pdv', 'ordem_servico']);
const KNOWN_ORIGINS: ReadonlySet<string> = new Set<string>(SALES_ORIGINS);

/** Tipo de origem gravado no razão (venda e cancelamento da venda de Vendas). */
export const SALES_INVENTORY_ORIGIN_KIND = 'venda';

/** Ator quando a venda não guarda quem gravou (não acontece no Postgres: `created_by`/`updated_by` são do serviço). */
export const SALES_INVENTORY_SYSTEM_ACTOR = 'sistema:vendas';

export const saleOutputEffectKey = (saleId: string, lineId: string): string => `sale-output:${saleId}:${lineId}`;
/** PEND-328: volta de uma devolução do cliente, `<prefixo>:<devolução>:<saída>`. A margem acha por ela a nota de devolução e a data dela. */
export const SALE_RETURN_EFFECT = 'sale-return';
/** A volta de uma devolução desfeita pelo cancelamento da nota (`sale-return-undo.service.ts`). */
export const SALE_RETURN_UNDO_EFFECT = 'sale-return-undo';
export const saleReversalEffectKey = (saleId: string, movementId: string): string => `sale-reversal:${saleId}:${movementId}`;

/**
 * Porta de reservas da F5-B4 (`ReservationPort<Tx>` do plano, Tarefa B4 "Interfaces"): o adaptador programa contra ela; a
 * B4 entrega a implementação e a junção liga. Não há `consume`: consumir é `consumeReservation` dentro do `post` (B2).
 */
export interface SalesReservationPort<Tx> {
  reserve(tx: Tx, scope: InventoryScope, actorId: string, input: {
    owner: { kind: 'venda' | 'ordem_servico' | 'manual'; id: string; lineId: string };
    productId: string; locationId: string; lotId: string | null; qtyMilli: number; expiresAt: string | null;
  }): Promise<{ reservationId: string; replayed: boolean }>;
  /** Várias linhas numa chamada (a B4 trava tudo na ordem fixa antes de aplicar). Preferida quando existe. */
  reserveMany?(tx: Tx, scope: InventoryScope, actorId: string, inputs: ReadonlyArray<Parameters<SalesReservationPort<Tx>['reserve']>[3]>): Promise<Array<{ reservationId: string; replayed: boolean }>>;
  release(tx: Tx, scope: InventoryScope, actorId: string, owner: { kind: string; id: string; lineId?: string }, reason: string): Promise<number>;
}

/** O que o adaptador usa do razão (o `StockLedgerService` da B2 atende). */
export type SalesInventoryLedger<Tx> = Pick<StockLedgerPort<Tx>, 'post'> & {
  resolveDefaultSalesLocation(tx: Tx, scope: InventoryScope, actorId: string, businessUnitId: string | null): Promise<LedgerLocationRow>;
};

/** Saída de venda já gravada (caminho novo). `qtyMilli` sempre > 0. */
export interface SaleOutputRow {
  id: string;
  productId: string;
  locationId: string;
  lotId: string | null;
  qtyMilli: number;
  originLineId: string | null;
  effectKey: string | null;
}

/** Uma linha da venda numa nota de devolução; `earlierMilli`: o que notas anteriores já devolveram da mesma linha. */
export interface ReturnedSaleLine { lineId: string; qtyMilli: number; earlierMilli: number }
/** Quanto volta de cada saída da venda. */
export interface SaleReturnPart { output: SaleOutputRow; productId: string; qtyMilli: number }

/** Leituras do adaptador, todas NA transação de quem chama (sem trava; a venda já está travada em T1). */
export interface SalesInventoryReads<Tx> extends BusinessTimeZoneSource<Tx> {
  /** Empresa da transação recebida pela porta (a venda não carrega o escopo). Falha fechada fora de `withTenantScope`. */
  scopeOf(tx: Tx): Promise<InventoryScope>;
  /** Quem gravou a venda/pedido por último (o mesmo ator da trilha de Vendas). */
  actorOf(tx: Tx, scope: InventoryScope, documentId: string): Promise<string>;
  products(tx: Tx, scope: InventoryScope, productIds: readonly string[]): Promise<Map<string, LedgerProductRow>>;
  /** Componentes ativos dos kits, na ordem do cadastro, com o fator de 4 casas. */
  kitComponents(tx: Tx, scope: InventoryScope, kitIds: readonly string[]): Promise<Map<string, Array<{ productId: string; factor4: number }>>>;
  /** `sale_output` do caminho novo gravados para a venda, `created_at, id`. */
  saleOutputs(tx: Tx, scope: InventoryScope, saleId: string): Promise<SaleOutputRow[]>;
  returnedTotals(tx: Tx, scope: InventoryScope, movementIds: readonly string[]): Promise<Map<string, ReturnedTotals>>;
  reserveOnSalesOrder(tx: Tx, scope: InventoryScope): Promise<boolean>;
  /** Reservas ATIVAS de dono `venda` com este documento (pedido), por id. */
  activeReservations(tx: Tx, scope: InventoryScope, ownerId: string): Promise<LedgerReservationRow[]>;
  /** FIX-F5-O3c (B5): reservas EXPIRADAS de dono `venda` com este documento (pedido) — o que a repetição pode repor. */
  expiredReservations(tx: Tx, scope: InventoryScope, ownerId: string): Promise<LedgerReservationRow[]>;
  /** FIX-F5-O3 (M3): saldos do produto no depósito, por lote (sem trava; a porta de reservas confere de novo sob trava). */
  lotBalances(tx: Tx, scope: InventoryScope, locationId: string, productId: string): Promise<LocationBalanceRow[]>;
}

/** Trilha na MESMA transação (componente de kit que arredondou para 0,000). */
export type SalesInventoryAuditWriter<Tx> = (event: LedgerAuditEvent, tx: Tx, context: { scope: InventoryScope; actorId: string }) => Promise<void>;

export interface SalesInventoryAdapterDeps<Tx> {
  ledger: SalesInventoryLedger<Tx>;
  reads: SalesInventoryReads<Tx>;
  /** Porta de reservas da B4 (junção). Sem ela: a venda baixa normalmente; reservar no pedido é recusado (não há como reservar). */
  reservations?: SalesReservationPort<Tx>;
  audit?: SalesInventoryAuditWriter<Tx>;
  /** Dia fixo (AAAA-MM-DD) para o FEFO da reserva do pedido, para teste. Sem ele: o dia de `now` no fuso da EMPRESA, lido na transação recebida. */
  today?: () => string;
  /** FIX-F5-O3b (R1): relógio do adaptador (a data de negócio `today` sai dele; o mesmo das reservas na fábrica). Padrão: agora. */
  now?: () => Date;
}

/** Erro do adaptador fora do razão (código estável, mensagem em português com a próxima ação). */
export class SalesInventoryError extends Error {
  readonly expose = true;

  constructor(readonly code: 'SALES_KIT_COMPONENTS_REQUIRED' | 'SALES_INVENTORY_RESERVATIONS_UNAVAILABLE' | 'SALES_INVENTORY_ORIGIN_UNKNOWN', message: string, readonly statusCode: number,
    readonly details?: Record<string, unknown>) {
    super(message);
    this.name = 'SalesInventoryError';
  }
}

/**
 * A origem não baixa pela porta (PDV)? Origem que Vendas não conhece → 422 SALES_INVENTORY_ORIGIN_UNKNOWN (FIX-F5-O3, B4):
 * nem baixa (risco de baixa dupla quando a origem já baixou por outro caminho) nem é ignorada calada.
 */
function skipsInventory(doc: Pick<SalesDocument, 'origin'>): boolean {
  if (!KNOWN_ORIGINS.has(doc.origin)) {
    throw new SalesInventoryError('SALES_INVENTORY_ORIGIN_UNKNOWN',
      `A origem "${String(doc.origin).slice(0, 40)}" deste documento não é uma origem de Vendas; o estoque não foi movimentado. Acione o suporte.`, 422,
      { origin: String(doc.origin).slice(0, 40) });
  }
  return SALES_INVENTORY_SKIPPED_ORIGINS.has(doc.origin);
}

/** PEND-278: quanto a venda tira do estoque de um produto. */
export type SaleOutputLine = { productId: string; productName: string; qtyMilli: number; /** Linhas da venda que levam o produto (o kit, pela linha dele). */ saleLineIds: string[] };

type OutflowLine = { lineId: string; productId: string; productName: string; qtyMilli: number; tracksLots: boolean };

/** FIX-F5-O3 (M3): linha do dono da reserva por lote — `<linha do pedido>:lote:<id do lote>` (estável na repetição). */
export const orderLotReservationLineId = (lineId: string, lotId: string): string => `${lineId}:lote:${lotId}`;
const isLotLineOf = (ownerLineId: string, lineId: string) => ownerLineId.startsWith(`${lineId}:lote:`);
/**
 * FIX-F5-O3c (B5): linha do dono para repor reserva expirada — `<linha>:lote:<lote>` se estiver livre entre as ATIVAS da linha
 * (o índice único do banco vale só para ativas); senão `<linha>:lote:<lote>:2`, `:3`… (nunca reaproveita a ativa do mesmo lote).
 */
function freeLotLineId(lineId: string, lotId: string, used: ReadonlySet<string>): string {
  const base = orderLotReservationLineId(lineId, lotId);
  if (!used.has(base)) return base;
  for (let suffix = 2; ; suffix += 1) if (!used.has(`${base}:${suffix}`)) return `${base}:${suffix}`;
}
type OutflowPlan = { lines: OutflowLine[]; roundedToZero: RoundedToZeroComponent[] };

const lower = (value: string) => value.toLowerCase();

export class SalesInventoryAdapter<Tx> implements InventoryPort<Tx> {
  private readonly ledger: SalesInventoryLedger<Tx>;
  private readonly reads: SalesInventoryReads<Tx>;
  private readonly reservations: SalesReservationPort<Tx> | undefined;
  private readonly audit: SalesInventoryAuditWriter<Tx> | undefined;
  private readonly now: () => Date;

  constructor(private readonly deps: SalesInventoryAdapterDeps<Tx>) {
    this.ledger = deps.ledger;
    this.reads = deps.reads;
    this.reservations = deps.reservations;
    this.audit = deps.audit;
    this.now = deps.now ?? (() => new Date());
  }

  /** O dia de negócio da empresa (FUSO-EMPRESA), na transação recebida e sem trava. */
  private async todayOf(tx: Tx, scope: InventoryScope): Promise<string> {
    return this.deps.today?.() ?? businessToday(this.now(), await businessTimeZoneOf(this.reads, tx, scope));
  }

  async onSaleConfirmed(tx: Tx, sale: SalesDocument): Promise<void> {
    if (sale.kind !== 'venda' || sale.status !== 'confirmada' || skipsInventory(sale)) return;
    await this.deliver(tx, sale, {});
  }

  /** PEND-278: o que a venda tira do estoque, somado por produto. Só lê. */
  async outputOf(tx: Tx, sale: SalesDocument): Promise<SaleOutputLine[]> {
    const { lines } = await this.plan(tx, await this.reads.scopeOf(tx), sale, 'venda');
    const byProduct = new Map<string, SaleOutputLine>();
    for (const { lineId, productId, productName, qtyMilli } of lines) {
      const known = byProduct.get(productId);
      byProduct.set(productId, { productId, productName, qtyMilli: (known?.qtyMilli ?? 0) + qtyMilli, saleLineIds: [...(known?.saleLineIds ?? []), lineId.split(':')[0]!] });
    }
    return [...byProduct.values()];
  }

  /** PEND-328: dos produtos da venda, os que não cabem no que há para vender no depósito padrão (lote vencido e reserva não contam). Só lê. */
  async shortagesOf(tx: Tx, sale: SalesDocument): Promise<Array<SaleOutputLine & { availableMilli: number }>> {
    const scope = await this.reads.scopeOf(tx);
    const [lines, today] = [await this.outputOf(tx, sale), await this.todayOf(tx, scope)];
    if (lines.length === 0) return [];
    const location = await this.defaultLocation(tx, scope, await this.reads.actorOf(tx, scope, sale.id));
    const short: Array<SaleOutputLine & { availableMilli: number }> = [];
    for (const line of lines) {
      const balances = await this.reads.lotBalances(tx, scope, location.id, line.productId);
      const availableMilli = balances.filter((row) => row.lotId === null || !isExpired(row.lotExpiresOn, today))
        .reduce((sum, row) => sum + Math.max(0, row.onHandMilli - row.reservedMilli - row.blockedMilli), 0);
      if (availableMilli < line.qtyMilli) short.push({ ...line, availableMilli });
    }
    return short;
  }

  /**
   * PEND-278 e PEND-328: a baixa fora da confirmação. Não olha a origem: quem chama já conferiu que nenhum outro caminho baixou esta venda.
   * Sai hoje, porque o razão não aceita data passada (o custo médio é sequencial); `skip`: produtos em que a pessoa escolheu não mexer.
   */
  async completeOutput(tx: Tx, sale: SalesDocument, options: { actorId: string; reason: string; skip: ReadonlySet<string> }): Promise<void> {
    await this.deliver(tx, sale, options);
  }

  private async deliver(tx: Tx, sale: SalesDocument, options: { actorId?: string; reason?: string; skip?: ReadonlySet<string> }): Promise<void> {
    const scope = await this.reads.scopeOf(tx);
    const full = await this.plan(tx, scope, sale, 'venda');
    const plan = options.skip ? { ...full, lines: full.lines.filter((line) => !options.skip!.has(line.productId)) } : full;
    if (plan.lines.length === 0 && plan.roundedToZero.length === 0) return;
    // Repetição para a mesma venda (a venda nasce uma vez; isto é só defesa): as saídas já estão no razão.
    if ((await this.reads.saleOutputs(tx, scope, sale.id)).length > 0) return;
    const actorId = options.actorId ?? await this.reads.actorOf(tx, scope, sale.id);
    const location = plan.lines.length > 0 ? await this.defaultLocation(tx, scope, actorId) : null;

    // Pedido faturado com reserva: cada linha consome UMA reserva ativa do pedido no mesmo produto e depósito, no `post`.
    // FIX-F5-O3b (R1): reserva de lote já VENCIDO (a reserva expira no fim do dia da validade do lote, mas a rotina
    // `reservas-expiradas` ainda não a fechou) não é consumida — a baixa daquela linha cai no FEFO normal, que só tira de lote
    // dentro da validade; a reserva é liberada depois do `post`, com as que sobraram.
    const reserved = sale.sourceDocumentId ? await this.reads.activeReservations(tx, scope, sale.sourceDocumentId) : [];
    const expiredLots = await this.expiredReservedLots(tx, scope, reserved);
    const onExpiredLot = (reservation: LedgerReservationRow) => reservation.lotId !== null && expiredLots.has(lower(reservation.lotId));
    const free = reserved.filter((reservation) => !onExpiredLot(reservation));
    const unusable = reserved.filter(onExpiredLot);
    const matches = (line: OutflowLine) => (reservation: LedgerReservationRow) =>
      lower(reservation.productId) === lower(line.productId) && lower(reservation.locationId) === lower(location!.id);
    const requests: StockMovementRequest[] = plan.lines.flatMap((line) => {
      const base = { kind: 'sale_output' as const, productId: line.productId, locationId: location!.id, origin: { kind: SALES_INVENTORY_ORIGIN_KIND, id: sale.id, lineId: line.lineId },
        reason: options.reason ?? `Venda nº ${sale.number}` };
      if (!line.tracksLots) {
        const index = free.findIndex(matches(line));
        const reservation = index >= 0 ? free.splice(index, 1)[0]! : null;
        return [{
          ...base, lotId: null, qtyMilli: line.qtyMilli,
          ...(reservation ? { consumeReservation: { kind: 'venda' as const, id: reservation.ownerId, lineId: reservation.ownerLineId } } : {}),
          effectKey: saleOutputEffectKey(sale.id, line.lineId),
        }];
      }
      // FIX-F5-O3 (M3): produto com lote — o pedido reservou por lote (uma reserva por lote): cada uma vira uma saída do lote
      // dela até a quantidade da linha; o que faltar sai por FEFO dentro do `post`.
      const parts: Array<{ reservation: LedgerReservationRow | null; qtyMilli: number }> = [];
      let remaining = line.qtyMilli;
      for (let index = free.findIndex(matches(line)); remaining > 0 && index >= 0; index = free.findIndex(matches(line))) {
        const reservation = free.splice(index, 1)[0]!;
        const take = Math.min(reservation.qtyMilli, remaining);
        parts.push({ reservation, qtyMilli: take });
        remaining -= take;
      }
      if (remaining > 0) parts.push({ reservation: null, qtyMilli: remaining });
      return parts.map((part, index) => ({
        ...base, lotId: part.reservation?.lotId ?? null, qtyMilli: part.qtyMilli,
        ...(part.reservation ? { consumeReservation: { kind: 'venda' as const, id: part.reservation.ownerId, lineId: part.reservation.ownerLineId } } : {}),
        effectKey: parts.length === 1 ? saleOutputEffectKey(sale.id, line.lineId) : `${saleOutputEffectKey(sale.id, line.lineId)}:parte-${index + 1}`,
      }));
    });
    await this.post(tx, scope, actorId, requests, plan.roundedToZero, options.reason ? 'A baixa não foi completada.' : 'A venda não foi confirmada.');
    // Reserva do pedido que a venda não usou (ou já vencida): liberada DEPOIS do `post` (T2 → T5 na ordem, ADR-0007 §2.9 (c2)).
    const leftover = [...free, ...unusable];
    if (leftover.length > 0 && this.reservations) {
      for (const reservation of leftover) {
        await this.reservations.release(tx, scope, actorId, { kind: 'venda', id: reservation.ownerId, lineId: reservation.ownerLineId },
          `Pedido faturado na venda nº ${sale.number}: reserva não usada pela venda`);
      }
    }
  }

  /**
   * PEND-328: o que uma devolução traz de volta das saídas da venda. Cada saída volta na proporção da linha (o kit, pelos componentes que saíram); a conta é
   * pelo acumulado das devoluções, para a soma das partes fechar com o todo. Nunca passa do que ainda está fora. Só lê.
   */
  async returnOf(tx: Tx, sale: SalesDocument, returned: readonly ReturnedSaleLine[]): Promise<SaleReturnPart[]> {
    const scope = await this.reads.scopeOf(tx);
    const outputs = await this.reads.saleOutputs(tx, scope, sale.id);
    if (outputs.length === 0) return [];
    const totals = await this.reads.returnedTotals(tx, scope, outputs.map((output) => output.id));
    const byLine = new Map(returned.map((line) => [lower(line.lineId), line]));
    // Lotes da mesma linha e produto: a proporção é da soma deles.
    const groups = new Map<string, SaleOutputRow[]>();
    for (const output of outputs) {
      const key = `${output.originLineId ?? ''}|${lower(output.productId)}`;
      groups.set(key, [...(groups.get(key) ?? []), output]);
    }
    return [...groups.values()].flatMap((group) => {
      const line = byLine.get(lower((group[0]!.originLineId ?? '').split(':')[0]!));
      const item = line && sale.items.find((candidate) => lower(candidate.id) === lower(line.lineId));
      if (!line || !item) return [];
      const [whole, left] = [quantityOf(item, item.description, 'venda'), group.reduce((sum, output) => sum + output.qtyMilli, 0)];
      const share = (qtyMilli: number) => Number((2n * BigInt(left) * BigInt(Math.min(qtyMilli, whole)) + BigInt(whole)) / (2n * BigInt(whole)));
      let wanted = share(line.earlierMilli + line.qtyMilli) - share(line.earlierMilli);
      return group.flatMap((output) => {
        const done = totals.get(output.id);
        const qtyMilli = done?.reversed ? 0 : Math.min(wanted, output.qtyMilli - (done?.qtyMilli ?? 0));
        wanted -= Math.max(0, qtyMilli);
        return qtyMilli > 0 ? [{ output, productId: lower(output.productId), qtyMilli }] : [];
      });
    });
  }

  /** PEND-328: volta ao estoque o que a pessoa confirmou, no depósito e no lote de onde saiu, pelo valor da saída (a última parte leva o resto). */
  async completeReturn(tx: Tx, sale: SalesDocument, options: { actorId: string; reason: string; returnId: string; parts: readonly SaleReturnPart[] }): Promise<void> {
    await this.post(tx, await this.reads.scopeOf(tx), options.actorId, options.parts.map(({ output, qtyMilli }) => ({
      kind: 'sale_reversal', productId: output.productId, locationId: output.locationId, lotId: output.lotId, qtyMilli, returnsMovementId: output.id,
      origin: { kind: SALES_INVENTORY_ORIGIN_KIND, id: sale.id, lineId: output.id }, effectKey: `${SALE_RETURN_EFFECT}:${options.returnId}:${output.id}`, reason: options.reason,
    } satisfies StockMovementRequest)), [], 'A devolução não foi gravada.');
  }

  async onSaleCancelled(tx: Tx, saleId: string): Promise<void> {
    const scope = await this.reads.scopeOf(tx);
    const outputs = await this.reads.saleOutputs(tx, scope, saleId);
    const totals = outputs.length > 0 ? await this.reads.returnedTotals(tx, scope, outputs.map((output) => output.id)) : new Map<string, ReturnedTotals>();
    const pending = outputs.flatMap((output) => {
      const done = totals.get(output.id);
      const remaining = output.qtyMilli - (done?.qtyMilli ?? 0);
      return done?.reversed || remaining <= 0 ? [] : [{ output, remaining }];
    });
    const actorId = pending.length > 0 || this.reservations ? await this.reads.actorOf(tx, scope, saleId) : SALES_INVENTORY_SYSTEM_ACTOR;
    if (pending.length > 0) {
      const requests: StockMovementRequest[] = pending.map(({ output, remaining }) => ({
        kind: 'sale_reversal',
        productId: output.productId,
        locationId: output.locationId,
        lotId: output.lotId,
        qtyMilli: remaining,
        reversesMovementId: output.id,
        origin: { kind: SALES_INVENTORY_ORIGIN_KIND, id: saleId, lineId: output.id },
        effectKey: saleReversalEffectKey(saleId, output.id),
        reason: 'Venda cancelada: estorno da saída de estoque',
      }));
      await this.post(tx, scope, actorId, requests, [], 'A venda não foi cancelada.');
    }
    // FIX-F5-O3 (B4): a reserva do PEDIDO não é tocada no cancelamento da venda — o pedido é outro documento (dono `venda` com o
    // id do PEDIDO): o faturamento consumiu no `post` e liberou o que sobrou, e o cancelamento do pedido libera pelo
    // `releaseForOrder`. Esta chamada só libera reserva cujo dono é a PRÓPRIA venda (hoje nenhuma é criada assim; fica de
    // defesa, depois do `post`, para não deixar reserva presa a uma venda cancelada).
    if (this.reservations) await this.reservations.release(tx, scope, actorId, { kind: 'venda', id: saleId }, 'Venda cancelada');
  }

  /**
   * Pedido aberto com "reservar no pedido" ligado: uma reserva por produto do pedido (kit pelos componentes) no depósito padrão
   * de venda. Desligado (padrão), origem ignorada ou nada a reservar: 0. Ligado sem a porta de reservas: 409 (não reserva
   * calado).
   */
  async reserveForOrder(tx: Tx, order: SalesDocument): Promise<{ reserved: number }> {
    if (order.kind !== 'pedido' || order.status !== 'aberto' || skipsInventory(order)) return { reserved: 0 };
    const scope = await this.reads.scopeOf(tx);
    if (!(await this.reads.reserveOnSalesOrder(tx, scope))) return { reserved: 0 };
    const plan = await this.plan(tx, scope, order, 'pedido');
    if (plan.lines.length === 0) return { reserved: 0 };
    if (!this.reservations) {
      throw new SalesInventoryError('SALES_INVENTORY_RESERVATIONS_UNAVAILABLE',
        'A reserva de estoque no pedido está ligada, mas o serviço de reservas não está disponível. Desligue "reservar no pedido" em Configurações → Estoque ou acione o suporte.',
        409);
    }
    const actorId = await this.reads.actorOf(tx, scope, order.id);
    const location = await this.defaultLocation(tx, scope, actorId);
    const lotted = plan.lines.some((line) => line.tracksLots);
    const existing = lotted ? await this.reads.activeReservations(tx, scope, order.id) : [];
    const expired = lotted ? await this.reads.expiredReservations(tx, scope, order.id) : [];
    const today = lotted ? await this.todayOf(tx, scope) : '';
    const inputs: Array<Parameters<SalesReservationPort<Tx>['reserve']>[3]> = [];
    let alreadyReserved = 0;
    // FIX-F5-O3b (R2): o que as linhas ANTERIORES deste pedido já vão reservar, por lote (duas linhas do mesmo produto, ou dois
    // kits com o mesmo componente, não contam o mesmo saldo duas vezes — antes a segunda linha dava 409 falso).
    const taken = new Map<string, number>();
    for (const line of plan.lines) {
      if (!line.tracksLots) {
        inputs.push({ owner: { kind: 'venda', id: order.id, lineId: line.lineId }, productId: line.productId, locationId: location.id, lotId: null, qtyMilli: line.qtyMilli, expiresAt: null });
        continue;
      }
      // Repetição: a linha já tem as reservas por lote (o FEFO de agora daria outra divisão); devolve as que existem — se a
      // quantidade da linha mudou, 409 INVENTORY_RESERVATION_CONFLICT, como a porta faz com a linha sem lote (FIX-F5-O3b, R2).
      // FIX-F5-O3c (B5): se parte das reservas da linha EXPIROU (lote vencido), a repetição repõe só o que falta, pelo FEFO, sem
      // tocar nas que seguem ativas — desde que o que falta caiba no que expirou (senão a quantidade mudou: 409 como antes).
      const mine = existing.filter((reservation) => isLotLineOf(reservation.ownerLineId, line.lineId));
      if (mine.length > 0) {
        const reservedMilli = mine.reduce((sum, reservation) => sum + reservation.qtyMilli, 0);
        const missingMilli = line.qtyMilli - reservedMilli;
        const expiredMilli = expired.filter((reservation) => isLotLineOf(reservation.ownerLineId, line.lineId) && lower(reservation.productId) === lower(line.productId))
          .reduce((sum, reservation) => sum + reservation.qtyMilli, 0);
        if ((missingMilli !== 0 && (missingMilli < 0 || missingMilli > expiredMilli)) || mine.some((reservation) => lower(reservation.productId) !== lower(line.productId))) {
          throw new InventoryHoldError('INVENTORY_RESERVATION_CONFLICT', undefined, { owner: { kind: 'venda', id: order.id, lineId: line.lineId }, reservedQtyMilli: reservedMilli,
            requestedQtyMilli: line.qtyMilli });
        }
        alreadyReserved += mine.length;
        if (missingMilli === 0) continue;
        const used = new Set(mine.map((reservation) => reservation.ownerLineId));
        for (const pick of await this.lotPicks(tx, scope, location, { ...line, qtyMilli: missingMilli }, order, taken, today)) {
          taken.set(pick.lotId, (taken.get(pick.lotId) ?? 0) + pick.qtyMilli);
          const ownerLineId = freeLotLineId(line.lineId, pick.lotId, used);
          used.add(ownerLineId);
          inputs.push({ owner: { kind: 'venda', id: order.id, lineId: ownerLineId }, productId: line.productId, locationId: location.id, lotId: pick.lotId,
            qtyMilli: pick.qtyMilli, expiresAt: null });
        }
        continue;
      }
      for (const pick of await this.lotPicks(tx, scope, location, line, order, taken, today)) {
        taken.set(pick.lotId, (taken.get(pick.lotId) ?? 0) + pick.qtyMilli);
        inputs.push({ owner: { kind: 'venda', id: order.id, lineId: orderLotReservationLineId(line.lineId, pick.lotId) }, productId: line.productId, locationId: location.id,
          lotId: pick.lotId, qtyMilli: pick.qtyMilli, expiresAt: null });
      }
    }
    if (inputs.length === 0) return { reserved: alreadyReserved };
    // Todas as linhas numa chamada (a porta trava na ordem fixa antes de aplicar); sem `reserveMany`, uma a uma na ordem do pedido.
    if (this.reservations.reserveMany) return { reserved: alreadyReserved + (await this.reservations.reserveMany(tx, scope, actorId, inputs)).length };
    for (const input of inputs) await this.reservations.reserve(tx, scope, actorId, input);
    return { reserved: alreadyReserved + inputs.length };
  }

  /**
   * FIX-F5-O3 (M3): os lotes da reserva de uma linha com lote, na ordem FEFO (a mesma regra do razão: validade crescente, sem
   * validade por último, código, id; vencido não se reserva). Leitura sem trava: a porta de reservas confere o disponível de
   * novo sob trava (T5) e recusa com 409 se outra transação levou o saldo no meio. `taken`: o que as linhas anteriores do mesmo
   * pedido já vão reservar em cada lote (FIX-F5-O3b, R2), descontado do disponível lido.
   */
  private async lotPicks(tx: Tx, scope: InventoryScope, location: LedgerLocationRow, line: OutflowLine, order: SalesDocument, taken: ReadonlyMap<string, number>, today: string) {
    const balances = await this.reads.lotBalances(tx, scope, location.id, line.productId);
    const candidates = balances.filter((row) => row.lotId !== null).map((row) => ({
      lotId: row.lotId!, lotCode: row.lotCode, expiresOn: row.lotExpiresOn,
      availableQtyMilli: row.onHandMilli - row.reservedMilli - row.blockedMilli - (taken.get(row.lotId!) ?? 0),
    }));
    try {
      return pickFefo(candidates, line.qtyMilli, today, { allowExpired: false });
    } catch (error) {
      if (error instanceof InventoryLedgerError && (error.code === 'INVENTORY_INSUFFICIENT_STOCK' || error.code === 'INVENTORY_LOT_EXPIRED')) {
        throw new InventoryLedgerError(error.code, `O pedido nº ${order.number} não foi reservado: ${line.productName} no depósito ${location.code}. ${error.message}`,
          { ...error.details, productId: line.productId, locationId: location.id, lineId: line.lineId });
      }
      throw error;
    }
  }

  /**
   * FIX-F5-O3b (R1): os lotes das reservas do pedido que já venceram na data de negócio (`today`, a mesma regra do FEFO: vence
   * hoje ainda sai). Leitura sem trava (o `post` confere de novo sob trava e recusa lote vencido).
   */
  private async expiredReservedLots(tx: Tx, scope: InventoryScope, reserved: readonly LedgerReservationRow[]): Promise<Set<string>> {
    const expired = new Set<string>();
    const pairs = new Map(reserved.filter((reservation) => reservation.lotId !== null)
      .map((reservation) => [`${lower(reservation.locationId)}|${lower(reservation.productId)}`, reservation]));
    if (pairs.size === 0) return expired;
    const today = await this.todayOf(tx, scope);
    for (const reservation of pairs.values()) {
      for (const row of await this.reads.lotBalances(tx, scope, reservation.locationId, reservation.productId)) {
        if (row.lotId !== null && isExpired(row.lotExpiresOn, today)) expired.add(lower(row.lotId));
      }
    }
    return expired;
  }

  /** Libera as reservas do pedido (cancelamento). Sem a porta de reservas não há reserva a liberar: 0. */
  async releaseForOrder(tx: Tx, orderId: string, reason: string): Promise<number> {
    if (!this.reservations) return 0;
    const scope = await this.reads.scopeOf(tx);
    const actorId = await this.reads.actorOf(tx, scope, orderId);
    return this.reservations.release(tx, scope, actorId, { kind: 'venda', id: orderId }, reason);
  }

  /* ---------------------------------------------------------------------------------------------- */

  /** Linhas físicas da venda/pedido em milésimos (serviço fora; kit pelos componentes), na ordem das linhas. */
  private async plan(tx: Tx, scope: InventoryScope, doc: SalesDocument, label: 'venda' | 'pedido'): Promise<OutflowPlan> {
    const productIdOf = (item: SalesDocumentItem) => lower(item.variantId ?? item.itemId);
    const products = await this.reads.products(tx, scope, doc.items.map(productIdOf));
    const kitIds = [...new Set(doc.items.map(productIdOf).filter((id) => products.get(id)?.type === 'kit'))];
    const components = kitIds.length > 0 ? await this.reads.kitComponents(tx, scope, kitIds) : new Map<string, Array<{ productId: string; factor4: number }>>();
    const componentIds = [...new Set([...components.values()].flat().map((component) => lower(component.productId)))].filter((id) => !products.has(id));
    if (componentIds.length > 0) for (const [id, row] of await this.reads.products(tx, scope, componentIds)) products.set(lower(id), row);

    const lines: OutflowLine[] = [];
    const roundedToZero: RoundedToZeroComponent[] = [];
    for (const item of doc.items) {
      const productId = productIdOf(item);
      const product = products.get(productId);
      if (!product) {
        throw new InventoryLedgerError('INVENTORY_PRODUCT_NOT_FOUND',
          `O item "${item.description}" da ${label} não está no catálogo desta empresa. Confira o item e tente de novo.`, { productId, lineId: item.id });
      }
      if (product.type === 'servico') continue;
      const qtyMilli = quantityOf(item, product.name, label);
      if (product.type === 'produto') {
        lines.push({ lineId: item.id, productId, productName: product.name, qtyMilli, tracksLots: product.tracksLots === true });
        continue;
      }
      // Kit: os componentes que são produto; serviço dentro do kit não mexe no estoque.
      const parts = (components.get(productId) ?? []).filter((component) => products.get(lower(component.productId))?.type === 'produto');
      if ((components.get(productId) ?? []).length === 0) {
        throw new SalesInventoryError('SALES_KIT_COMPONENTS_REQUIRED',
          `O kit ${product.name} está sem componentes no catálogo. Cadastre os componentes do kit antes de vender (o kit baixa o estoque pelos componentes).`, 409,
          { productId, lineId: item.id });
      }
      const expanded = expandKitComponents({
        kitProductId: productId, qtyMilli, components: parts.map((part) => ({ productId: lower(part.productId), factor4: part.factor4 })),
        origin: { kind: SALES_INVENTORY_ORIGIN_KIND, id: doc.id, lineId: item.id },
      });
      roundedToZero.push(...expanded.roundedToZero);
      // O mesmo componente duas vezes no kit vira uma saída só da linha (uma chave de efeito por linha e componente).
      const grouped = new Map<string, number>();
      for (const component of expanded.components) grouped.set(component.productId, (grouped.get(component.productId) ?? 0) + component.qtyMilli);
      for (const [componentId, componentMilli] of grouped) {
        lines.push({ lineId: `${item.id}:${componentId}`, productId: componentId, productName: products.get(componentId)?.name ?? componentId, qtyMilli: componentMilli,
          tracksLots: products.get(componentId)?.tracksLots === true });
      }
    }
    return { lines, roundedToZero };
  }

  private async defaultLocation(tx: Tx, scope: InventoryScope, actorId: string): Promise<LedgerLocationRow> {
    try {
      // Vendas não tem unidade de negócio: o depósito padrão de venda da EMPRESA (sem unidade). Empresa sem nenhum depósito
      // ganha o "PRINCIPAL" (provisionado pelo razão, ADR-0007 §2.9 (j4)).
      return await this.ledger.resolveDefaultSalesLocation(tx, scope, actorId, null);
    } catch (error) {
      if (error instanceof InventoryLedgerError && error.code === 'INVENTORY_DEFAULT_LOCATION_MISSING') {
        throw new InventoryLedgerError('INVENTORY_DEFAULT_LOCATION_MISSING',
          'A empresa ainda não tem depósito padrão de venda (depósito sem unidade de negócio). Marque um depósito como padrão de venda em Estoque → Depósitos e confirme a venda de novo.',
          error.details);
      }
      throw error;
    }
  }

  private async post(tx: Tx, scope: InventoryScope, actorId: string, requests: StockMovementRequest[], roundedToZero: RoundedToZeroComponent[], prefix: string): Promise<PostedMovement[]> {
    const audit = this.audit;
    try {
      return await this.ledger.post(tx, scope, actorId, requests, {
        roundedToZero,
        ...(audit ? { audit: (event: LedgerAuditEvent, auditTx: Tx) => audit(event, auditTx, { scope, actorId }) } : {}),
      });
    } catch (error) {
      // FIX-F5-O3b (R1): o lote vencido sem outro lote dentro da validade também diz que a venda não foi confirmada.
      if (error instanceof InventoryLedgerError && (error.code === 'INVENTORY_INSUFFICIENT_STOCK' || error.code === 'INVENTORY_LOT_EXPIRED')) {
        throw new InventoryLedgerError(error.code, `${prefix} ${error.message}`, error.details);
      }
      throw error;
    }
  }
}

/** Quantidade da linha (texto de máquina com até 4 casas) → milésimos; 4ª casa diferente de zero é recusada (nunca arredonda calado). */
function quantityOf(item: SalesDocumentItem, productName: string, label: 'venda' | 'pedido'): number {
  let qtyMilli: number | null = null;
  try {
    qtyMilli = parseQuantityMachine(String(item.quantity));
  } catch (error) {
    if (!(error instanceof InventoryMathError)) throw error;
  }
  if (qtyMilli !== null && qtyMilli > 0) return qtyMilli;
  // FIX-F5-O3 (B4): zero ou negativa tem a mensagem dela (antes saía "mais de 3 casas decimais").
  if (qtyMilli !== null || /^\s*-/u.test(String(item.quantity))) {
    throw new InventoryLedgerError('INVENTORY_QUANTITY_INVALID',
      `A quantidade ${item.quantity} de ${productName} na ${label} precisa ser maior que zero. Corrija a quantidade e tente de novo.`,
      { lineId: item.id, quantity: item.quantity });
  }
  throw new InventoryLedgerError('INVENTORY_QUANTITY_PRECISION',
    `A quantidade ${item.quantity} de ${productName} na ${label} tem mais de 3 casas decimais: o estoque guarda até o milésimo (0,001). Ajuste a quantidade e tente de novo.`,
    { lineId: item.id, quantity: item.quantity });
}

/* ------------------------------------------------------------------------------------------------
 * Postgres: leituras na transação da venda (dz23_app, RLS por empresa)
 * ---------------------------------------------------------------------------------------------- */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const rowsOf = (result: { rows: unknown[] }) => result.rows as Array<Record<string, unknown>>;
const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));

export class PostgresSalesInventoryReads implements SalesInventoryReads<LedgerSqlClient> {
  constructor(private readonly repository: StockLedgerRepository<LedgerSqlClient> = new PostgresStockLedgerRepository()) {}

  async businessTimeZone(tx: LedgerSqlClient, scope: InventoryScope): Promise<string> {
    return readCompanyTimeZone(tx, scope);
  }

  async scopeOf(tx: LedgerSqlClient): Promise<InventoryScope> {
    const result = await tx.execute(sql`
      SELECT pg_catalog.current_setting('dz23.tenant_id', true) AS tenant_id, pg_catalog.current_setting('dz23.company_id', true) AS company_id
    `);
    const row = rowsOf(result)[0] ?? {};
    const tenantId = typeof row.tenant_id === 'string' ? row.tenant_id : '';
    const companyId = typeof row.company_id === 'string' ? row.company_id : '';
    // Falha fechada: a porta só roda dentro de withTenantScope (a transação da venda).
    if (!tenantId || !companyId) throw new Error('SALES_INVENTORY_TRANSACTION_WITHOUT_SCOPE');
    return { tenantId, companyId };
  }

  async actorOf(tx: LedgerSqlClient, scope: InventoryScope, documentId: string): Promise<string> {
    if (!UUID.test(documentId)) return SALES_INVENTORY_SYSTEM_ACTOR;
    const result = await tx.execute(sql`
      SELECT COALESCE(updated_by, created_by) AS actor FROM public.sales_documents
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${documentId}::uuid
    `);
    const actor = text(rowsOf(result)[0]?.actor);
    return actor && actor.trim() !== '' ? actor.slice(0, 200) : SALES_INVENTORY_SYSTEM_ACTOR;
  }

  products(tx: LedgerSqlClient, scope: InventoryScope, productIds: readonly string[]): Promise<Map<string, LedgerProductRow>> {
    return this.repository.loadProducts(tx, scope, productIds);
  }

  async kitComponents(tx: LedgerSqlClient, scope: InventoryScope, kitIds: readonly string[]): Promise<Map<string, Array<{ productId: string; factor4: number }>>> {
    const ids = [...new Set(kitIds)].filter((id) => UUID.test(id));
    const components = new Map<string, Array<{ productId: string; factor4: number }>>();
    if (ids.length === 0) return components;
    const result = await tx.execute(sql`
      SELECT kit_item_id::text AS kit_id, COALESCE(component_variant_id, component_item_id)::text AS product_id, quantity::text AS quantity
        FROM public.catalog_kit_components
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND deleted_at IS NULL
         AND kit_item_id::text IN (${sql.join(ids.map((id) => sql`${lower(id)}`), sql`, `)})
       ORDER BY kit_item_id, position, id
    `);
    for (const row of rowsOf(result)) {
      const factor4 = numericToFactor4(String(row.quantity));
      if (factor4 <= 0) continue;
      const kitId = String(row.kit_id);
      components.set(kitId, [...(components.get(kitId) ?? []), { productId: String(row.product_id), factor4 }]);
    }
    return components;
  }

  async saleOutputs(tx: LedgerSqlClient, scope: InventoryScope, saleId: string): Promise<SaleOutputRow[]> {
    const result = await tx.execute(sql`
      SELECT m.id::text AS id, m.product_id::text AS product_id, m.location_id::text AS location_id, m.lot_id::text AS lot_id,
             m.quantity::text AS quantity, m.origin_line_id, m.effect_key
        FROM public.inventory_stock_movements AS m
       WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId}
         AND m.origin_kind = ${SALES_INVENTORY_ORIGIN_KIND} AND m.origin_id = ${saleId}
         AND m.movement_type = 'sale_output' AND m.location_id IS NOT NULL AND m.reverses_movement_id IS NULL
       ORDER BY m.created_at, m.id
    `);
    return rowsOf(result).map((row) => ({
      id: String(row.id),
      productId: String(row.product_id),
      locationId: String(row.location_id),
      lotId: text(row.lot_id),
      qtyMilli: Math.abs(numericToQtyMilli(String(row.quantity))),
      originLineId: text(row.origin_line_id),
      effectKey: text(row.effect_key),
    }));
  }

  returnedTotals(tx: LedgerSqlClient, scope: InventoryScope, movementIds: readonly string[]): Promise<Map<string, ReturnedTotals>> {
    return this.repository.returnedTotals(tx, scope, movementIds);
  }

  async reserveOnSalesOrder(tx: LedgerSqlClient, scope: InventoryScope): Promise<boolean> {
    const result = await tx.execute(sql`
      SELECT reserve_on_sales_order FROM public.inventory_settings WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
    `);
    return rowsOf(result)[0]?.reserve_on_sales_order === true;
  }

  lotBalances(tx: LedgerSqlClient, scope: InventoryScope, locationId: string, productId: string): Promise<LocationBalanceRow[]> {
    return this.repository.readLocationBalances(tx, scope, [{ locationId: lower(locationId), productId: lower(productId) }]);
  }

  activeReservations(tx: LedgerSqlClient, scope: InventoryScope, ownerId: string): Promise<LedgerReservationRow[]> {
    return this.reservationsByStatus(tx, scope, ownerId, 'ativa');
  }

  expiredReservations(tx: LedgerSqlClient, scope: InventoryScope, ownerId: string): Promise<LedgerReservationRow[]> {
    return this.reservationsByStatus(tx, scope, ownerId, 'expirada');
  }

  private async reservationsByStatus(tx: LedgerSqlClient, scope: InventoryScope, ownerId: string, status: 'ativa' | 'expirada'): Promise<LedgerReservationRow[]> {
    const result = await tx.execute(sql`
      SELECT id::text AS id, location_id::text AS location_id, product_id::text AS product_id, lot_id::text AS lot_id, quantity::text AS quantity,
             owner_kind, owner_id, owner_line_id
        FROM public.inventory_reservations
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND status = ${status}
         AND owner_kind = 'venda' AND owner_id = ${ownerId}
       ORDER BY created_at, id
    `);
    return rowsOf(result).map((row) => ({
      id: String(row.id),
      locationId: String(row.location_id),
      productId: String(row.product_id),
      lotId: text(row.lot_id),
      qtyMilli: numericToQtyMilli(String(row.quantity)),
      ownerKind: String(row.owner_kind),
      ownerId: String(row.owner_id),
      ownerLineId: String(row.owner_line_id),
    }));
  }
}

/** O adaptador no Postgres: o razão da B2 (repositório Postgres) e as leituras acima, na transação da venda. */
export function createPostgresSalesInventoryAdapter(options: {
  ledger?: SalesInventoryLedger<LedgerSqlClient>;
  reservations?: SalesReservationPort<LedgerSqlClient>;
  audit?: SalesInventoryAuditWriter<LedgerSqlClient>;
  /** FIX-F5-O3b (R1): relógio do adaptador (o mesmo das reservas). Padrão: agora. */
  now?: () => Date;
} = {}): SalesInventoryAdapter<LedgerSqlClient> {
  const repository = new PostgresStockLedgerRepository();
  return new SalesInventoryAdapter<LedgerSqlClient>({
    ledger: options.ledger ?? new StockLedgerService<LedgerSqlClient>(repository),
    reads: new PostgresSalesInventoryReads(repository),
    ...(options.reservations ? { reservations: options.reservations } : {}),
    ...(options.audit ? { audit: options.audit } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
}

/* ------------------------------------------------------------------------------------------------
 * Memória (testes e app de teste): sobre o razão em memória da B2
 * ---------------------------------------------------------------------------------------------- */

export interface InMemorySalesInventoryOptions {
  /** A transação em memória não carrega a empresa: o escopo vem daqui (uma empresa por app de teste). */
  scope: InventoryScope;
  kits?: Map<string, Array<{ productId: string; factor4: number }>>;
  reserveOnSalesOrder?: boolean;
  /** Reservas criadas pelo dublê da B4 (o razão em memória guarda o estado; aqui só o índice por dono). */
  reservations?: () => LedgerReservationRow[];
  actorId?: string;
}

export class InMemorySalesInventoryReads implements SalesInventoryReads<unknown> {
  constructor(private readonly repository: InMemoryStockLedgerRepository, private readonly options: InMemorySalesInventoryOptions) {}

  async scopeOf(): Promise<InventoryScope> {
    return this.options.scope;
  }

  async actorOf(): Promise<string> {
    return this.options.actorId ?? SALES_INVENTORY_SYSTEM_ACTOR;
  }

  products(tx: unknown, scope: InventoryScope, productIds: readonly string[]): Promise<Map<string, LedgerProductRow>> {
    return this.repository.loadProducts(tx, scope, productIds);
  }

  async kitComponents(_tx: unknown, _scope: InventoryScope, kitIds: readonly string[]): Promise<Map<string, Array<{ productId: string; factor4: number }>>> {
    const result = new Map<string, Array<{ productId: string; factor4: number }>>();
    for (const id of kitIds) {
      const parts = this.options.kits?.get(lower(id));
      if (parts) result.set(lower(id), parts.map((part) => ({ productId: lower(part.productId), factor4: part.factor4 })));
    }
    return result;
  }

  async saleOutputs(_tx: unknown, scope: InventoryScope, saleId: string): Promise<SaleOutputRow[]> {
    return this.repository.movements(scope)
      .filter((row) => row.kind === 'sale_output' && row.reversesMovementId === null && row.locationId !== null && row.originKind === SALES_INVENTORY_ORIGIN_KIND && row.originId === saleId)
      .map((row) => ({
        id: row.id, productId: row.productId, locationId: row.locationId!, lotId: row.lotId, qtyMilli: Math.abs(row.qtyMilli), originLineId: row.originLineId, effectKey: row.effectKey,
      }));
  }

  returnedTotals(tx: unknown, scope: InventoryScope, movementIds: readonly string[]): Promise<Map<string, ReturnedTotals>> {
    return this.repository.returnedTotals(tx, scope, movementIds);
  }

  async reserveOnSalesOrder(): Promise<boolean> {
    return this.options.reserveOnSalesOrder === true;
  }

  lotBalances(tx: unknown, scope: InventoryScope, locationId: string, productId: string): Promise<LocationBalanceRow[]> {
    return this.repository.readLocationBalances(tx, scope, [{ locationId: lower(locationId), productId: lower(productId) }]);
  }

  async activeReservations(_tx: unknown, scope: InventoryScope, ownerId: string): Promise<LedgerReservationRow[]> {
    return this.byStatus(scope, ownerId, 'ativa');
  }

  async expiredReservations(_tx: unknown, scope: InventoryScope, ownerId: string): Promise<LedgerReservationRow[]> {
    return this.byStatus(scope, ownerId, 'expirada');
  }

  private byStatus(scope: InventoryScope, ownerId: string, status: 'ativa' | 'expirada'): LedgerReservationRow[] {
    return (this.options.reservations?.() ?? [])
      .filter((row) => row.ownerKind === 'venda' && row.ownerId === ownerId && this.repository.reservationRow(scope, row.id)?.status === status);
  }
}

/** O adaptador sobre o razão em memória da B2 (`StockLedgerService` + `InMemoryStockLedgerRepository`). */
export function createInMemorySalesInventoryAdapter(repository: InMemoryStockLedgerRepository, options: InMemorySalesInventoryOptions & {
  reservationsPort?: SalesReservationPort<unknown>;
  today?: () => string;
}): SalesInventoryAdapter<unknown> {
  return new SalesInventoryAdapter<unknown>({
    ledger: new StockLedgerService<unknown>(repository, options.today ? { today: options.today } : {}),
    reads: new InMemorySalesInventoryReads(repository, options),
    ...(options.reservationsPort ? { reservations: options.reservationsPort } : {}),
    ...(options.today ? { today: options.today } : {}),
  });
}
