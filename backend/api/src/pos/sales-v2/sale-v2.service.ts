import { randomUUID } from 'node:crypto';

import { expandKitComponents, isInventoryLedgerError } from '../../inventory/ledger/index.js';
import { AccessDeniedError, accessDeniedMessage } from '../../access-control/require-access.js';
import { buildPosOutboxEffectKey } from '../pos.integration-outbox.js';
import { PosError } from '../pos.errors.js';
import { TefSaleLinkError } from '../tef/index.js';
import { unsavedPosSale } from './legacy-sale.js';
import {
  cancelPreviewHash,
  cashRefundOf,
  checkPayments,
  computeSaleTotals,
  deriveSaleIdempotencyKey,
  requireCancelReason,
  saleV2Fingerprint,
} from './sale-totals.js';
import { CARD_METHODS, SaleV2Error } from './sale-v2.types.js';

import type { PublicBuyerRefusal } from '../../../../shared/src/public-buyer.js';
import type { RoundedToZeroComponent, StockMovementRequest } from '../../inventory/ledger/index.js';
import type { CardMethod, CardTransaction, CardTransactionRow, TefActorContext } from '../tef/index.js';
import type { SaleTaxesOnTop } from '../../sales/sale-price.port.js';
import type { PosSale } from '../pos.types.js';
import type { CheckedPayments } from './sale-totals.js';
import type { KitComposition, SaleV2Backend, SaleV2CatalogProduct, SaleV2ShiftRow, SaleV2Terminal, StoredSaleV2 } from './sale-v2.repository.js';
import type {
  PosSaleV2,
  PosSaleV2CancelPreview,
  PosSaleV2Input,
  PosSaleV2ItemInput,
  PosSaleV2Preview,
  SaleV2ActorContext,
  SaleV2Scope,
} from './sale-v2.types.js';

/**
 * F5-D3 (ADR-0008 §2.3, §2.6, §2.8; ADR-0007 §2.9): venda do PDV v2. "Preparar fora, conferir dentro":
 *
 *   FORA (transação curta de leitura): validação, totais em centavos (`sale-totals.ts`), pagamentos e troco, impressão digital,
 *   terminal, turno (conferência rápida SEM trava, só para falhar cedo), catálogo e kits (expansão em milésimos, NBR 5891).
 *   DENTRO (uma transação da empresa, nesta ordem — ADR-0008 §2.3 / ADR-0007 T1…T7):
 *     T1 reivindicação da chave `pos-v2:<deviceId>:<clientSaleId>` (`INSERT … ON CONFLICT`): mesma chave + mesma impressão → a
 *        venda gravada (`replayed`, sem nova baixa); outra impressão → 409 POS_IDEMPOTENCY_CONFLICT. Depois, a cobrança aprovada
 *        do cartão (D4) travada e conferida (é da própria venda);
 *     T2–T5 `StockLedgerPort.post` (`pos_sale`, depósito padrão do TERMINAL — ou o padrão da unidade dele —, FEFO dentro do razão);
 *     T6 `SELECT … FOR SHARE` no turno — o ÚLTIMO — e a conferência do estado (`fechando` → 409 POS_SHIFT_CLOSING; fechado/divergente
 *        → 409 POS_SHIFT_CLOSED) e do dono ("só os seus");
 *     T7 venda (com troco), pagamentos, movimento de caixa, financeiro da F3, vínculo da cobrança, outbox, pendência do espelho em
 *        Vendas e trilha. Nenhuma venda faz `UPDATE` na linha do turno.
 *   Cancelar: T1 a venda (`FOR UPDATE`), o espelho (trava fiscal da F4) e as cobranças dela → prévia conferida → T3–T5 estorno pelo
 *   VALOR EXATO de cada saída (`reversesMovementId`, mesmo depósito e lote) → T6 turno DA VENDA (correção O8: `fechando` → 409
 *   POS_SHIFT_CLOSING, também na prévia) e turno ATUAL do terminal com `FOR UPDATE` quando há dinheiro a devolver (F5-D2, evento
 *   `estorno_venda`) → T7. A cobrança no cartão é desfeita na maquininha DEPOIS do COMMIT.
 *
 * A rota antiga (`/api/pos/sales/finalize`, `/api/pos/sales/:id/cancel`) usa este mesmo núcleo pela `PosRepository` (mesma ordem de
 * travas), com os códigos que ela já publicou (opções `legacy`).
 */

export interface FinalizeOptions {
  /** Rota antiga: chave livre do cliente e impressão "pos-sale-legacy:" (a v2 deriva as duas). */
  idempotencyKey?: string;
  fingerprint?: string;
  legacy?: boolean;
}

export interface CancelInput { reason: string; previewHash: string; idempotencyKey: string }

export interface CancelOptions {
  legacy?: { operator: string; reason: string };
}

export interface SaleV2ServiceOptions {
  /** Maquininha ligada (TEF_PROVIDER ≠ nenhum): cartão na venda v2 exige a cobrança aprovada (422 POS_TEF_TRANSACTION_REQUIRED). */
  tefRequired?: boolean;
  /** Passos DEPOIS do COMMIT na maquininha (confirmar a venda; desfazer a cobrança da venda cancelada). */
  tef?: {
    confirm(ctx: TefActorContext, id: string): Promise<CardTransaction>;
    completeSaleCancellation(ctx: TefActorContext, id: string): Promise<CardTransaction>;
  } | null;
  now?: () => Date;
  /**
   * R27: a CBS e o IBS que estão dentro do preço, calculados pela conta única ANTES da transação da venda. Nunca lança nem segura o caixa: sem
   * resposta a tempo, `null`, e a sincronização com Vendas acerta o título depois.
   */
  taxes?: (ctx: SaleV2ActorContext, sale: PosSale) => Promise<SaleTaxesOnTop | null>;
  /** R27: dá para vender hoje a este cliente (id do cadastro)? `null` = dá. Só responde da Reforma em diante. */
  buyerRefusal?: (scope: SaleV2Scope, partyId: string) => Promise<PublicBuyerRefusal | null>;
  /** Janela antes da 1ª consulta do desfazimento (padrão: a da D4, 2 min). */
  tefCheckDelayMs?: number;
  /** FIX-F5-O4b (M1): teto da leitura completa da rota antiga (`listAll`); padrão `LIST_ALL_MAX`. */
  listAllMax?: number;
}

export type FinalizeResult = PosSaleV2 & { replayed: boolean };
export type CancelResult = { sale: PosSaleV2; replayed: boolean; cards: CardTransaction[] };

interface PreparedSale {
  key: string;
  fingerprint: string;
  saleId: string;
  shift: SaleV2ShiftRow;
  terminal: SaleV2Terminal;
  totals: ReturnType<typeof computeSaleTotals>;
  payments: CheckedPayments;
  lines: Array<{ item: PosSaleV2ItemInput; product: SaleV2CatalogProduct; priceDivergenceCents: number | null }>;
  components: ReadonlyMap<string, NonNullable<KitComposition>>;
  physical: Array<{ productId: string; lotId: string | null; qtyMilli: number }>;
  roundedToZero: RoundedToZeroComponent[];
  inventoryKey: string;
  financeKey: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/** FIX-F5-O4 (B2): tamanho da página da leitura completa da rota antiga. */
export const LIST_ALL_PAGE = 1_000;
/**
 * FIX-F5-O4b (M1): teto da leitura completa da rota antiga (a resposta antiga não pagina e é montada na memória do processo da
 * API). Passou dele → 422 POS_SALE_LIST_TOO_LARGE com a próxima ação (a lista paginada da v2); nunca a lista cortada calada.
 */
export const LIST_ALL_MAX = 100_000;
const reais =(cents: number): number => cents / 100;
const trimmed = (value: string | undefined | null, max: number, field: string): string | null => {
  if (value === undefined || value === null) return null;
  const text = value.trim();
  if (text.length === 0) return null;
  if (text.length > max) throw new SaleV2Error('POS_SALE_INVALID', `${field}: use até ${max} caracteres.`, { field });
  return text;
};

/**
 * FIX-O13C (H-01): o cliente da venda do PDV é o id (UUID) de uma pessoa do cadastro DA EMPRESA, gravado minúsculo — a LGPD do
 * titular acha a venda pelo id. Texto livre (nome, documento) não entra: 422 nas rotas novas; a venda offline fica recusada e
 * guardada no servidor com este motivo.
 */
export const POS_SALE_CLIENT_NOT_FOUND_MESSAGE =
  'Cliente não encontrado nesta empresa: escolha o cliente na lista do cadastro (o id da pessoa) ou deixe em branco para consumidor final.';

/** O cliente como é gravado: UUID minúsculo; o que não tem forma de UUID volta como veio (aparado), para a rota antiga. */
export function normalizedClientId(value: string | undefined | null): string | null {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length === 0) return null;
  return UUID.test(text) ? text.toLowerCase() : text;
}

function pgCode(error: unknown): string | null {
  let current = error as { code?: unknown; cause?: unknown } | undefined;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) return current.code;
    current = current.cause as typeof current;
  }
  return null;
}

/**
 * FIX-F5-O4 (B2): quem grava venda decide a trilha — uma função (a trilha na transação) ou `null` (quem chama grava a dela).
 * Sem a decisão (contexto montado sem `audit`), nada é gravado: falha fechada, erro interno (não é erro de quem vende).
 */
function requireAuditDecision(ctx: SaleV2ActorContext): void {
  if (ctx.audit !== null && typeof ctx.audit !== 'function') throw new Error('POS_SALE_AUDIT_DECISION_REQUIRED');
}

/** FIX-F5-O4b (M1): a lista da rota antiga passou do teto — erro do contrato antigo (`PosError`), com a próxima ação. */
function listTooLarge(max: number): PosError {
  return new PosError('POS_SALE_LIST_TOO_LARGE',
    `A lista de vendas do caixa passou de ${max.toLocaleString('pt-BR')} vendas e não cabe numa resposta só. Use a lista paginada do caixa novo `
    + '(GET /api/pos/v2/sales), página por página pelo cursor ou por turno (shiftId).', 422);
}

/** Impasse/serialização/trava esgotada nunca vira 500 (ADR-0007 §2.9 (i)). */
function translate(error: unknown): unknown {
  const code = pgCode(error);
  if (code === '40P01' || code === '40001' || code === '55P03') return new SaleV2Error('POS_SALE_CONCURRENT_UPDATE');
  return error;
}

export class SaleV2Service<Tx = unknown> {
  private readonly tefRequired: boolean;
  private readonly now: () => Date;

  constructor(private readonly backend: SaleV2Backend<Tx>, private readonly options: SaleV2ServiceOptions = {}) {
    this.tefRequired = options.tefRequired === true;
    this.now = options.now ?? (() => new Date());
  }

  /* ------------------------------------------------------------------------------------------
   * Prévia (sem gravar)
   * ---------------------------------------------------------------------------------------- */

  async preview(ctx: SaleV2ActorContext, input: Omit<PosSaleV2Input, 'payments' | 'changeCents' | 'deviceId' | 'clientSaleId'>): Promise<PosSaleV2Preview> {
    const totals = computeSaleTotals(input.items, input.discountCents);
    await this.assertBuyer(ctx.scope, input.clientId);
    return this.run(ctx.scope, async (tx) => {
      const { terminal, shift } = await this.readTerminalAndShift(tx, ctx, input.terminalId, input.shiftId, 'none');
      await this.assertDiscountLimit(tx, ctx, input);
      const catalog = await this.readCatalog(tx, ctx.scope, input.items, { offline: false, legacy: false });
      const location = terminal.defaultLocationId ?? (await this.backend.effects.defaultLocation(tx, ctx.scope, ctx.actorId, shift.businessUnitId)).id;
      const keys = catalog.physical.map((line) => ({ productId: line.productId, locationId: location, lotId: line.lotId }));
      const available = keys.length > 0 ? await this.backend.effects.available(tx, ctx.scope, keys) : new Map<string, number>();
      const short = new Set<string>();
      for (const line of catalog.physical) {
        const have = available.get(`${line.productId}|${location}|${line.lotId ?? ''}`) ?? 0;
        if (have < line.qtyMilli) short.add(line.productId.toLowerCase());
      }
      return {
        subtotalCents: totals.subtotalCents,
        discountCents: totals.discountCents,
        totalCents: totals.totalCents,
        lines: input.items.map((item, index) => {
          const product = catalog.lines[index]!.product;
          const parts = product.type === 'kit' ? (catalog.kitParts.get(product.id) ?? []) : [item.productId.toLowerCase()];
          return { productId: item.productId, totalCents: totals.lines[index]!.totalCents, available: product.type === 'servico' || parts.every((id) => !short.has(id)) };
        }),
      };
    });
  }

  /* ------------------------------------------------------------------------------------------
   * Finalizar
   * ---------------------------------------------------------------------------------------- */

  async finalize(ctx: SaleV2ActorContext, input: PosSaleV2Input, options: FinalizeOptions = {}): Promise<FinalizeResult> {
    requireAuditDecision(ctx);
    const legacy = options.legacy === true;
    const prepared = await this.prepare(ctx, input, options);
    if ('replay' in prepared) return { ...this.view(prepared.replay), replayed: true };
    // Venda sem internet já aconteceu e cartão da maquininha já foi cobrado: não há o que evitar aqui, e a nota confere o comprador de novo.
    if (!input.offline && prepared.payments.payments.every((payment) => payment.tefTransactionId === null)) await this.assertBuyer(ctx.scope, input.clientId);
    const taxes = await this.options.taxes?.(ctx, unsavedPosSale(prepared, { clientId: normalizedClientId(input.clientId), vendor: input.vendor, createdAt: this.now().toISOString() })) ?? null;
    const result = await this.run(ctx.scope, (tx) => this.finalizeIn(tx, ctx, input, prepared, legacy, taxes));
    if (!result.replayed) await this.afterFinalize(ctx, prepared);
    return { ...this.view(result.sale), replayed: result.replayed };
  }

  /**
   * Junção F5 onda 4 (rota antiga, comportamento publicado da F2): a repetição pela chave devolve a venda já gravada ANTES de
   * procurar o caixa aberto — o caixa pode ter fechado depois da primeira tentativa (timeout, clique duplo). Mesma chave com
   * outro conteúdo → 409 POS_IDEMPOTENCY_CONFLICT; "só os seus" vale também aqui. Sem venda gravada com a chave → `null`
   * (quem chama segue o caminho normal). Só leitura, sem trava.
   *
   * FIX-F5-O4 (B1): a reivindicação fica na unidade do TURNO, que o corpo da rota antiga pode não trazer (ou trazer quando o
   * caixa era da empresa). `businessUnitIds` são as unidades onde procurar, na ordem (a do corpo, depois a da empresa — `null`
   * — como reserva, depois as unidades que a pessoa vê): a primeira com a mesma impressão devolve a venda; nenhuma com a mesma
   * e alguma com outra → 409. Só unidades do alcance da pessoa (e a RLS da sessão) — a visibilidade continua a mesma.
   */
  async replayByKey(ctx: SaleV2ActorContext, input: { businessUnitIds: ReadonlyArray<string | null>; idempotencyKey: string; fingerprint: string }): Promise<FinalizeResult | null> {
    const key = input.idempotencyKey.trim();
    if (key.length === 0) return null;
    const units = [...new Set(input.businessUnitIds.map((unit) => (unit === null ? null : unit.toLowerCase())))];
    const existing = await this.run(ctx.scope, async (tx) => {
      let conflict = false;
      for (const unit of units) {
        const prior = await this.backend.repository.findClaim(tx, ctx.scope, unit, key);
        if (!prior?.saleId) continue;
        if (prior.fingerprint !== null && prior.fingerprint !== input.fingerprint) {
          conflict = true;
          continue;
        }
        const sale = await this.backend.repository.sale(tx, ctx.scope, prior.saleId, 'none');
        if (!sale) continue;
        this.requireOwner(ctx, sale.ownerId);
        return sale;
      }
      if (conflict) throw new SaleV2Error('POS_IDEMPOTENCY_CONFLICT');
      return null;
    });
    return existing ? { ...this.view(existing), replayed: true } : null;
  }

  private async prepare(ctx: SaleV2ActorContext, input: PosSaleV2Input, options: FinalizeOptions): Promise<PreparedSale | { replay: StoredSaleV2 }> {
    const legacy = options.legacy === true;
    const key = options.idempotencyKey ?? deriveSaleIdempotencyKey(input.deviceId, input.clientSaleId);
    if (key.length < 16 || key.length > 128) throw new SaleV2Error('POS_SALE_INVALID', 'Chave de envio (idempotencyKey): use de 16 a 128 caracteres.');
    if (!UUID.test(String(input.terminalId))) throw new SaleV2Error('POS_SALE_INVALID', 'Terminal: use o id do terminal no formato UUID.', { field: 'terminalId' });
    if (!UUID.test(String(input.shiftId))) throw new SaleV2Error('POS_SALE_INVALID', 'Turno: use o id do turno no formato UUID.', { field: 'shiftId' });
    trimmed(input.clientId, 160, 'Cliente');
    trimmed(input.vendor, 160, 'Vendedor');
    trimmed(input.observations, 2000, 'Observações');
    const totals = computeSaleTotals(input.items, input.discountCents);
    // FIX-F5-O4c (B2): sem folga também no modo da rota antiga — a `PosRepository` já ajusta os pagamentos ao total do servidor
    // (`fitLegacyPayments`, a folga de 1 centavo da R-F5-14 mora lá); aqui a soma tem de ser exata.
    const payments = checkPayments(input.payments, input.changeCents, totals.totalCents);
    if (!legacy) {
      for (const [index, payment] of payments.payments.entries()) {
        if (CARD_METHODS.has(payment.method) && this.tefRequired && payment.tefTransactionId === null) {
          throw new SaleV2Error('POS_TEF_TRANSACTION_REQUIRED', undefined, { payment: index + 1 });
        }
      }
      const tefIds = payments.payments.map((payment) => payment.tefTransactionId).filter((id): id is string => id !== null);
      if (new Set(tefIds).size !== tefIds.length) throw new SaleV2Error('POS_TEF_TRANSACTION_REQUIRED', 'A mesma cobrança da maquininha apareceu em dois pagamentos. Use uma cobrança por pagamento.');
    }
    const fingerprint = options.fingerprint ?? saleV2Fingerprint(input);
    const saleId = randomUUID();
    return this.run(ctx.scope, async (tx): Promise<PreparedSale | { replay: StoredSaleV2 }> => {
      const { terminal, shift } = await this.readTerminalAndShift(tx, ctx, input.terminalId, input.shiftId, 'none');
      // Repetição (timeout, fila offline, clique duplo): a venda já gravada volta como está, mesmo com o turno já fechado; outro
      // conteúdo com a mesma chave → 409. A corrida de duas conexões é decidida dentro, na reivindicação (T1).
      const prior = await this.backend.repository.findClaim(tx, ctx.scope, shift.businessUnitId, key);
      if (prior) {
        if (prior.fingerprint !== null && prior.fingerprint !== fingerprint) throw new SaleV2Error('POS_IDEMPOTENCY_CONFLICT');
        const existing = prior.saleId ? await this.backend.repository.sale(tx, ctx.scope, prior.saleId, 'none') : null;
        if (existing) {
          this.requireOwner(ctx, existing.ownerId);
          return { replay: existing };
        }
      }
      // Conferência rápida do estado, SEM trava (só para falhar cedo); a que vale é a de dentro, sob o FOR SHARE (T6).
      if (shift.status === 'fechando') throw new SaleV2Error('POS_SHIFT_CLOSING');
      if (shift.status !== 'aberto') throw new SaleV2Error('POS_SHIFT_CLOSED');
      // FIX-O13C (H-01): rota nova → o cliente é o id de uma pessoa desta empresa (422). A rota antiga segue aceitando o que
      // aceitava (contrato publicado), gravado aparado e com o UUID minúsculo.
      if (!legacy) await this.assertClient(tx, ctx, input.clientId);
      await this.assertDiscountLimit(tx, ctx, input);
      const catalog = await this.readCatalog(tx, ctx.scope, input.items, { offline: input.offline !== undefined, legacy });
      const unit = shift.businessUnitId ?? undefined;
      return {
        key, fingerprint, saleId, shift, terminal, totals, payments,
        lines: catalog.lines, components: catalog.components, physical: catalog.physical, roundedToZero: catalog.roundedToZero(saleId),
        inventoryKey: buildPosOutboxEffectKey({ ...ctx.scope, ...(unit ? { businessUnitId: unit } : {}), saleId, integration: 'inventory' }),
        financeKey: buildPosOutboxEffectKey({ ...ctx.scope, ...(unit ? { businessUnitId: unit } : {}), saleId, integration: 'finance' }),
      };
    });
  }

  private async finalizeIn(tx: Tx, ctx: SaleV2ActorContext, input: PosSaleV2Input, prepared: PreparedSale, legacy: boolean,
    taxes: SaleTaxesOnTop | null): Promise<{ sale: StoredSaleV2; replayed: boolean }> {
    const { repository, effects } = this.backend;
    const scope = ctx.scope;
    // T1 — reivindicação da chave.
    const claim = await repository.claim(tx, scope, { businessUnitId: prepared.shift.businessUnitId, key: prepared.key, fingerprint: prepared.fingerprint, actorId: ctx.actorId });
    if (claim.kind !== 'claimed') {
      if (claim.kind === 'existing' && claim.fingerprint !== null && claim.fingerprint !== prepared.fingerprint) throw new SaleV2Error('POS_IDEMPOTENCY_CONFLICT');
      const existing = claim.kind === 'existing' && claim.saleId ? await repository.sale(tx, scope, claim.saleId, 'none') : null;
      if (!existing) throw new SaleV2Error('POS_FINALIZE_IN_PROGRESS');
      this.requireOwner(ctx, existing.ownerId);
      return { sale: existing, replayed: true };
    }
    // T1 (documentos da própria venda) — cobranças aprovadas do cartão, em ordem de id.
    const tefRows: CardTransactionRow[] = [];
    const cardPayments = prepared.payments.payments.filter((payment) => payment.tefTransactionId !== null)
      .sort((a, b) => (a.tefTransactionId! < b.tefTransactionId! ? -1 : 1));
    for (const payment of cardPayments) {
      try {
        tefRows.push(await effects.lockApprovedTef(tx, scope, {
          transactionId: payment.tefTransactionId!, shiftId: prepared.shift.id, method: payment.method as CardMethod,
          installments: payment.installments ?? 1, amountCents: payment.amountCents,
        }));
      } catch (error) {
        if (error instanceof TefSaleLinkError) throw new SaleV2Error('POS_TEF_TRANSACTION_REQUIRED');
        throw error;
      }
    }
    // T2–T5 — razão de estoque (depósito padrão do terminal; FEFO dentro do `post`).
    const posted = prepared.physical.length > 0 || prepared.roundedToZero.length > 0
      ? await this.postSaleStock(tx, ctx, prepared, legacy)
      : [];
    // T6 — o turno, por ÚLTIMO, com FOR SHARE; estado e dono conferidos sob a trava.
    const shift = await repository.shift(tx, scope, prepared.shift.id, 'share');
    if (!shift) throw this.shiftNotFound(ctx);
    this.requireOwner(ctx, shift.createdBy);
    if (shift.terminalId !== prepared.terminal.id) throw new SaleV2Error('POS_SHIFT_TERMINAL_MISMATCH');
    if (shift.status === 'fechando') throw new SaleV2Error('POS_SHIFT_CLOSING');
    if (shift.status !== 'aberto') throw new SaleV2Error('POS_SHIFT_CLOSED');
    // T7 — só inserções.
    const lotOf = new Map<string, Set<string | null>>();
    for (const movement of posted) {
      const set = lotOf.get(movement.productId.toLowerCase()) ?? new Set<string | null>();
      set.add(movement.lotId);
      lotOf.set(movement.productId.toLowerCase(), set);
    }
    const saleUnit = shift.businessUnitId;
    await repository.insertSale(tx, scope, {
      id: prepared.saleId, shiftId: shift.id, terminalId: prepared.terminal.id, businessUnitId: saleUnit,
      clientId: normalizedClientId(trimmed(input.clientId, 160, 'Cliente')), vendor: trimmed(input.vendor, 160, 'Vendedor'), observations: trimmed(input.observations, 2000, 'Observações'),
      subtotalCents: prepared.totals.subtotalCents, discountCents: prepared.totals.discountCents, totalCents: prepared.totals.totalCents,
      changeCents: prepared.payments.changeCents,
      items: prepared.lines.map(({ item, product, priceDivergenceCents }) => {
        const lots = lotOf.get(item.productId.toLowerCase());
        const single = lots && lots.size === 1 ? [...lots][0]! : null;
        return {
          productId: item.productId.toLowerCase(), name: product.name, qtyMilli: item.qtyMilli, unitPriceCents: item.unitPriceCents, discountCents: item.discountCents,
          lotId: item.lotId ? item.lotId.toLowerCase() : product.type === 'produto' ? single : null, priceDivergenceCents, stockPending: false,
          kitComponents: product.type === 'kit' ? prepared.components.get(product.id) ?? null : null,
        };
      }),
      payments: prepared.payments.payments.map((payment) => ({ method: payment.method, amountCents: payment.amountCents, installments: payment.installments })),
      actorId: ctx.actorId,
    });
    const netCash = prepared.payments.cashDeliveredCents - prepared.payments.changeCents;
    if (netCash > 0) {
      await repository.insertCashSale(tx, scope, {
        shiftId: shift.id, businessUnitId: saleUnit, saleId: prepared.saleId, amountCents: netCash,
        operator: trimmed(input.vendor, 160, 'Vendedor') ?? shift.operator, actorId: ctx.actorId,
      });
    }
    await effects.recordFinance(tx, {
      scope, businessUnitId: saleUnit, saleId: prepared.saleId, effectKey: prepared.financeKey,
      payments: prepared.payments.net.map((payment) => ({ method: payment.method, amount: reais(payment.amountCents), ...(payment.installments ? { installments: payment.installments } : {}) })),
      total: reais(prepared.totals.totalCents), actorId: ctx.actorId, clientId: normalizedClientId(trimmed(input.clientId, 160, 'Cliente')), taxes,
    });
    for (const row of tefRows) await effects.linkTef(tx, scope, row, prepared.saleId, ctx.actorId);
    await repository.insertOutbox(tx, scope, [
      {
        businessUnitId: saleUnit, saleId: prepared.saleId, integration: 'inventory', effectKey: prepared.inventoryKey,
        payload: {
          reason: 'Venda PDV', origem: 'pdv-v2',
          items: prepared.lines.map(({ item, product }) => ({ productId: item.productId.toLowerCase(), name: product.name, unitPrice: reais(item.unitPriceCents), quantity: item.qtyMilli / 1000 })),
          movimentos: posted.map((movement) => movement.id),
          lowStockProductIds: [...new Set(posted.filter((movement) => movement.lowStock).map((movement) => movement.productId))],
        },
      },
      { businessUnitId: saleUnit, saleId: prepared.saleId, integration: 'finance', effectKey: prepared.financeKey, payload: { origin: 'pdv', totalCents: prepared.totals.totalCents, clientId: normalizedClientId(input.clientId) } },
    ]);
    await repository.registerSalesSync(tx, scope, { saleId: prepared.saleId, action: 'espelhar', actorId: ctx.actorId, businessUnitId: saleUnit });
    await repository.finishClaim(tx, scope, claim.claimId, prepared.saleId);
    const sale = await repository.sale(tx, scope, prepared.saleId, 'none');
    if (!sale) throw new SaleV2Error('POS_SALE_WRITE_FAILED');
    if (ctx.audit) {
      await ctx.audit({
        action: 'pos.sale.created', resource: 'pos_sales', recordId: sale.id, scope: { tenantId: scope.tenantId, companyId: scope.companyId },
        summary: `Venda do caixa gravada: total ${sale.totalCents} centavos, ${sale.items.length} item(ns), troco ${sale.changeCents} centavos`,
        after: { shiftId: sale.shiftId, terminalId: sale.terminalId, totalCents: sale.totalCents, changeCents: sale.changeCents, payments: sale.payments, itens: sale.items.length },
      }, this.backend.auditTransaction(tx));
    }
    return { sale, replayed: false };
  }

  private async postSaleStock(tx: Tx, ctx: SaleV2ActorContext, prepared: PreparedSale, legacy: boolean) {
    const { effects } = this.backend;
    const location = prepared.terminal.defaultLocationId
      ?? (await effects.defaultLocation(tx, ctx.scope, ctx.actorId, prepared.shift.businessUnitId)).id;
    const requests: StockMovementRequest[] = prepared.physical.map((line) => ({
      kind: 'pos_sale', productId: line.productId, locationId: location, lotId: line.lotId, qtyMilli: line.qtyMilli,
      origin: { kind: 'pdv_venda', id: prepared.saleId, lineId: line.lotId ? `${line.productId}:${line.lotId}` : line.productId },
      effectKey: line.lotId ? `${prepared.inventoryKey}:${line.productId}:${line.lotId}` : `${prepared.inventoryKey}:${line.productId}`,
      reason: 'Venda PDV',
    }));
    try {
      return await effects.postStock(tx, ctx.scope, ctx.actorId, requests, { roundedToZero: prepared.roundedToZero, audit: effects.stockAudit({ scope: ctx.scope, actorId: ctx.actorId }) });
    } catch (error) {
      // Rota antiga: o código publicado (POS_INSUFFICIENT_STOCK). Venda v2 online: 409 INVENTORY_INSUFFICIENT_STOCK (ADR-0008 §5).
      if (legacy && isInventoryLedgerError(error) && error.code === 'INVENTORY_INSUFFICIENT_STOCK') {
        throw Object.assign(new PosError('POS_INSUFFICIENT_STOCK', error.message, 409), { details: error.details });
      }
      throw error;
    }
  }

  private async afterFinalize(ctx: SaleV2ActorContext, prepared: PreparedSale): Promise<void> {
    const tef = this.options.tef;
    if (!tef) return;
    for (const payment of prepared.payments.payments) {
      if (!payment.tefTransactionId) continue;
      // Avisar a maquininha DEPOIS do COMMIT (a D4 confirma; falha não desfaz nada e pode ser repetida).
      await tef.confirm(this.tefContext(ctx), payment.tefTransactionId).catch(() => undefined);
    }
  }

  /* ------------------------------------------------------------------------------------------
   * Cancelar
   * ---------------------------------------------------------------------------------------- */

  async cancelPreview(ctx: SaleV2ActorContext, saleId: string): Promise<PosSaleV2CancelPreview> {
    return this.run(ctx.scope, async (tx) => {
      const sale = await this.backend.repository.sale(tx, ctx.scope, saleId, 'none');
      if (!sale) throw new SaleV2Error('POS_SALE_NOT_FOUND');
      this.requireOwner(ctx, sale.ownerId, 'delete');
      // Correção O8 (P-D7-e): a prévia devolve o mesmo motivo do cancelamento (turno da venda em fechamento → 409).
      const shift = await this.backend.repository.shift(tx, ctx.scope, sale.shiftId, 'none');
      this.requireShiftNotClosing(shift);
      const cards = await this.linkedCards(tx, ctx.scope, sale.id);
      return this.cancelPreviewOf(sale, cards);
    });
  }

  async cancel(ctx: SaleV2ActorContext, saleId: string, input: CancelInput, options: CancelOptions = {}): Promise<CancelResult> {
    requireAuditDecision(ctx);
    const legacy = options.legacy;
    const reason = legacy ? legacy.reason : requireCancelReason(input.reason);
    if (!legacy) {
      const key = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
      if (key.length < 16 || key.length > 128) throw new SaleV2Error('POS_SALE_INVALID', 'Chave de envio (idempotencyKey): use de 16 a 128 caracteres.');
    }
    const result = await this.run(ctx.scope, (tx) => this.cancelIn(tx, ctx, saleId, input, reason, legacy?.operator ?? null));
    const cards: CardTransaction[] = [];
    if (!result.replayed && this.options.tef) {
      // A maquininha é chamada DEPOIS do COMMIT (o pedido de desfazimento já ficou gravado na cobrança).
      // Falha aqui não desfaz o cancelamento: a cobrança fica com o desfazimento em andamento (visível na tela e na rotina
      // `reconsulta-tef`), e o desfazimento pode ser repetido.
      for (const id of result.cardIds) {
        const card = await this.options.tef.completeSaleCancellation(this.tefContext(ctx), id).catch(() => null);
        if (card) cards.push(card);
      }
    }
    return { sale: this.view(result.sale), replayed: result.replayed, cards };
  }

  private async cancelIn(tx: Tx, ctx: SaleV2ActorContext, saleId: string, input: CancelInput, reason: string, legacyOperator: string | null) {
    const { repository, effects } = this.backend;
    const scope = ctx.scope;
    // T1 — a venda.
    const sale = await repository.sale(tx, scope, saleId, 'update');
    if (!sale) throw legacyOperator !== null ? new PosError('POS_SALE_NOT_FOUND', 'Venda do caixa não encontrada nesta empresa. Atualize a lista de vendas.', 404) : new SaleV2Error('POS_SALE_NOT_FOUND');
    this.requireOwner(ctx, sale.ownerId, 'delete');
    if (sale.status === 'cancelada') return { sale, replayed: true, cardIds: [] as string[] };
    // T1 (domínio da venda) — espelho em Vendas e nota fiscal viva (F4-H1); cobranças do cartão da venda.
    await effects.assertNoLiveFiscalDocument(tx, scope, sale.id);
    const cards = await this.linkedCards(tx, scope, sale.id);
    const preview = this.cancelPreviewOf(sale, cards);
    if (legacyOperator === null && (typeof input.previewHash !== 'string' || input.previewHash !== preview.previewHash)) {
      throw new SaleV2Error('POS_SALE_PREVIEW_STALE');
    }
    // T3–T5 — estorno de estoque pelo valor exato de cada saída da venda.
    const unit = sale.businessUnitId ?? undefined;
    const inventoryKey = buildPosOutboxEffectKey({ ...scope, ...(unit ? { businessUnitId: unit } : {}), saleId: sale.id, integration: 'inventory' });
    const reversalKey = buildPosOutboxEffectKey({ ...scope, ...(unit ? { businessUnitId: unit } : {}), saleId: sale.id, integration: 'inventory_reversal' });
    const originals = (await effects.saleMovements(tx, scope, inventoryKey)).filter((movement) => movement.kind === 'pos_sale');
    const fallback = originals.some((movement) => movement.locationId === null)
      ? (await effects.defaultLocation(tx, scope, ctx.actorId, sale.businessUnitId)).id : null;
    const requests: StockMovementRequest[] = originals.map((original) => ({
      kind: 'pos_reversal', productId: original.productId, locationId: original.locationId ?? fallback!, lotId: original.lotId,
      qtyMilli: Math.abs(original.qtyMilli), reversesMovementId: original.id,
      origin: { kind: 'pdv_cancelamento', id: sale.id, lineId: original.id },
      effectKey: `${reversalKey}:${original.id}`, reason: reason.slice(0, 500),
    }));
    const reversed = requests.length > 0 ? await effects.postStock(tx, scope, ctx.actorId, requests, {}) : [];
    // T6 — correção O8 (P-D7-e): o turno DA VENDA, por último, sob trava. Em fechamento → 409 POS_SHIFT_CLOSING (o estorno
    // entraria na contagem já em curso); a transação é desfeita, nada muda. Com dinheiro a devolver a trava já é FOR UPDATE
    // (o turno atual do terminal costuma ser o mesmo: sem subir de FOR SHARE para FOR UPDATE, sem impasse entre dois
    // cancelamentos); sem dinheiro, FOR SHARE (o fechamento, FOR UPDATE, espera ou é esperado).
    const saleShift = await repository.shift(tx, scope, sale.shiftId, preview.refundCashCents > 0 ? 'update' : 'share');
    this.requireShiftNotClosing(saleShift);
    // T6 — dinheiro devolvido sai do turno ATUAL do terminal (FOR UPDATE); sem turno aberto → 409 POS_SHIFT_REQUIRED.
    if (preview.refundCashCents > 0) {
      await effects.refundCash(tx, {
        scope, actorId: ctx.actorId, foreignShift: ctx.foreignShift, originalShiftId: sale.shiftId, saleId: sale.id,
        amountCents: preview.refundCashCents, reason, operator: legacyOperator ?? ctx.actorId,
      });
    }
    // T7.
    if (!(await repository.markCanceled(tx, scope, sale.id, { reason, operator: legacyOperator ?? ctx.actorId, actorId: ctx.actorId }))) {
      throw legacyOperator !== null
        ? new PosError('POS_SALE_CANCEL_CONFLICT', 'A venda mudou enquanto era cancelada. Atualize a tela e tente de novo.', 409)
        : new SaleV2Error('POS_SALE_CONCURRENT_UPDATE');
    }
    const financeKey = buildPosOutboxEffectKey({ ...scope, ...(unit ? { businessUnitId: unit } : {}), saleId: sale.id, integration: 'finance' });
    const financeReversalKey = buildPosOutboxEffectKey({ ...scope, ...(unit ? { businessUnitId: unit } : {}), saleId: sale.id, integration: 'finance_reversal' });
    await effects.reverseFinance(tx, {
      scope, businessUnitId: sale.businessUnitId, saleId: sale.id, effectKey: financeReversalKey, originalEffectKey: financeKey,
      payments: sale.payments.map((payment) => ({ method: payment.method, amount: reais(payment.amountCents) })), total: reais(sale.totalCents),
      actorId: ctx.actorId, clientId: sale.clientId, reason,
    });
    const nextCheckAt = new Date(this.now().getTime() + (this.options.tefCheckDelayMs ?? 2 * 60_000)).toISOString();
    for (const card of cards) await effects.markTefCancellation(tx, scope, card, ctx.actorId, nextCheckAt);
    await repository.insertOutbox(tx, scope, [
      { businessUnitId: sale.businessUnitId, saleId: sale.id, integration: 'inventory_reversal', effectKey: reversalKey,
        payload: { reason, items: sale.items.map((item) => ({ productId: item.productId, name: item.name, unitPrice: reais(item.unitPriceCents), quantity: item.qtyMilli / 1000 })), movimentos: reversed.map((movement) => movement.id) } },
      { businessUnitId: sale.businessUnitId, saleId: sale.id, integration: 'finance_reversal', effectKey: financeReversalKey,
        payload: { reason, totalCents: -sale.totalCents, clientId: sale.clientId } },
    ]);
    await repository.registerSalesSync(tx, scope, { saleId: sale.id, action: 'cancelar', actorId: ctx.actorId, businessUnitId: sale.businessUnitId });
    const updated = await repository.sale(tx, scope, sale.id, 'none');
    if (!updated) throw new SaleV2Error('POS_SALE_WRITE_FAILED');
    if (ctx.audit) {
      await ctx.audit({
        action: 'pos.sale.canceled', resource: 'pos_sales', recordId: sale.id, scope: { tenantId: scope.tenantId, companyId: scope.companyId },
        summary: `Venda do caixa cancelada: total ${sale.totalCents} centavos, dinheiro devolvido ${preview.refundCashCents} centavos. Motivo: ${reason}`,
        before: { status: sale.status }, after: { status: 'cancelada', refundCashCents: preview.refundCashCents, estornos: reversed.length, cartoes: cards.map((card) => card.id) },
      }, this.backend.auditTransaction(tx));
    }
    return { sale: updated, replayed: false, cardIds: cards.filter((card) => card.status === 'aprovada' && card.pendingOperation === null).map((card) => card.id) };
  }

  /** Cobranças da venda travadas (`FOR UPDATE`, documentos da própria venda — T1), em ordem de id. */
  private async linkedCards(tx: Tx, scope: SaleV2Scope, saleId: string): Promise<CardTransactionRow[]> {
    return this.backend.effects.lockSaleTef(tx, scope, saleId);
  }

  private cancelPreviewOf(sale: StoredSaleV2, cards: readonly CardTransactionRow[]): PosSaleV2CancelPreview {
    const refundCashCents = cashRefundOf(sale.payments, sale.changeCents);
    const cardTransactionIds = cards.filter((card) => card.status === 'aprovada').map((card) => card.id);
    return {
      sale: this.view(sale), refundCashCents, cardTransactionIds,
      previewHash: cancelPreviewHash({
        saleId: sale.id, status: sale.status, totalCents: sale.totalCents, changeCents: sale.changeCents, refundCashCents, payments: sale.payments, cardTransactionIds,
      }),
    };
  }

  /* ------------------------------------------------------------------------------------------
   * Leitura
   * ---------------------------------------------------------------------------------------- */

  async get(ctx: SaleV2ActorContext, saleId: string): Promise<PosSaleV2> {
    return this.run(ctx.scope, async (tx) => {
      const sale = await this.backend.repository.sale(tx, ctx.scope, saleId, 'none');
      if (!sale) throw new SaleV2Error('POS_SALE_NOT_FOUND');
      this.requireOwner(ctx, sale.ownerId, 'view');
      return this.view(sale);
    });
  }

  /** Lista paginada (`created_at DESC, id DESC`); "só os seus" = vendas dos turnos que a pessoa abriu. */
  async list(ctx: SaleV2ActorContext, query: { shiftId?: string; limit?: number; cursor?: string }): Promise<{ items: PosSaleV2[]; nextCursor: string | null }> {
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50), 1), 200);
    const cursor = decodeCursor(query.cursor);
    const rows = await this.run(ctx.scope, (tx) => this.backend.repository.listSales(tx, ctx.scope, {
      ownerId: ctx.ownerOnly ? ctx.actorId : null, ...(query.shiftId ? { shiftId: query.shiftId } : {}), limit: limit + 1, cursor,
    }));
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return { items: page.map((sale) => this.view(sale)), nextCursor: rows.length > limit && last ? encodeCursor(last.cursorAt ?? last.createdAt, last.id) : null };
  }

  /**
   * Rota antiga: TODAS as vendas visíveis, `created_at DESC, id DESC` (a resposta antiga não pagina). FIX-F5-O4 (B2): lê em
   * páginas de `LIST_ALL_PAGE` pelo cursor (com os microssegundos do banco), numa transação só. FIX-F5-O4b (M1): com teto
   * (`listAllMax`, padrão `LIST_ALL_MAX`): lê no máximo teto + 1 linhas; passou do teto → 422 POS_SALE_LIST_TOO_LARGE (nunca a
   * lista cortada calada, nunca a empresa inteira na memória da API).
   */
  async listAll(ctx: SaleV2ActorContext): Promise<PosSaleV2[]> {
    const max = this.options.listAllMax ?? LIST_ALL_MAX;
    const all = await this.run(ctx.scope, async (tx) => {
      const rows: StoredSaleV2[] = [];
      let cursor: { createdAt: string; id: string } | null = null;
      for (;;) {
        const limit = Math.min(LIST_ALL_PAGE, max + 1 - rows.length);
        const page = await this.backend.repository.listSales(tx, ctx.scope, { ownerId: ctx.ownerOnly ? ctx.actorId : null, limit, cursor });
        rows.push(...page);
        if (rows.length > max) throw listTooLarge(max);
        const last = page[page.length - 1];
        if (page.length < limit || !last) return rows;
        cursor = { createdAt: last.cursorAt ?? last.createdAt, id: last.id };
      }
    });
    return all.map((sale) => this.view(sale));
  }

  /* ------------------------------------------------------------------------------------------
   * Apoio
   * ---------------------------------------------------------------------------------------- */

  /**
   * SEG-13: a mesma alçada das Vendas. Desconto somado (linhas + cabeçalho) acima do limite da empresa, sobre o valor cheio,
   * exige `sales.approve`. Vale na prévia e ao finalizar; o preço cheio já é conferido com o catálogo.
   */
  private async assertDiscountLimit(tx: Tx, ctx: SaleV2ActorContext, input: Pick<PosSaleV2Input, 'items' | 'discountCents'>): Promise<void> {
    const discount = input.items.reduce((total, item) => total + BigInt(item.discountCents), BigInt(input.discountCents));
    if (discount === 0n || ctx.canApproveDiscount === true) return;
    const maxBp = await this.backend.repository.maxDiscountBp(tx, ctx.scope);
    const gross = BigInt(computeSaleTotals(input.items.map((item) => ({ ...item, discountCents: 0 })), 0).subtotalCents);
    if (discount * 10_000n > BigInt(maxBp) * gross) throw new SaleV2Error('POS_DISCOUNT_APPROVAL_REQUIRED', undefined, { maxDiscountBp: maxBp });
  }

  /** R27: cliente órgão público, da Reforma em diante: recusa antes de cobrar. Cliente que não é do cadastro (rota antiga) não tem o que conferir. */
  private async assertBuyer(scope: SaleV2Scope, clientId: string | undefined | null): Promise<void> {
    const client = normalizedClientId(clientId);
    if (client === null || !UUID.test(client)) return;
    const refusal = await this.options.buyerRefusal?.(scope, client);
    if (refusal) throw new SaleV2Error('POS_PUBLIC_BUYER', `${refusal.message} ${refusal.nextStep}`, { field: 'clientId', reason: refusal.code, nextStep: refusal.nextStep });
  }

  /** FIX-O13C (H-01): o cliente informado é o id (UUID) de uma pessoa não excluída desta empresa; senão 422 POS_SALE_INVALID. */
  private async assertClient(tx: Tx, ctx: SaleV2ActorContext, clientId: string | undefined | null): Promise<void> {
    const client = normalizedClientId(clientId);
    if (client === null) return;
    const party = UUID.test(client) ? await this.backend.repository.findParty(tx, ctx.scope, client) : null;
    if (party === null || ctx.reachesParty?.(party) === false) {
      throw new SaleV2Error('POS_SALE_INVALID', POS_SALE_CLIENT_NOT_FOUND_MESSAGE, { field: 'clientId' });
    }
  }

  private async readTerminalAndShift(tx: Tx, ctx: SaleV2ActorContext, terminalId: string, shiftId: string, lock: 'none' | 'share') {
    const terminal = await this.backend.repository.terminal(tx, ctx.scope, terminalId);
    if (!terminal) throw new SaleV2Error('POS_TERMINAL_NOT_FOUND');
    if (!terminal.active) throw new SaleV2Error('POS_TERMINAL_INACTIVE');
    const shift = await this.backend.repository.shift(tx, ctx.scope, shiftId, lock);
    if (!shift) throw this.shiftNotFound(ctx);
    this.requireOwner(ctx, shift.createdBy);
    if (shift.terminalId !== terminal.id) throw new SaleV2Error('POS_SHIFT_TERMINAL_MISMATCH');
    return { terminal, shift };
  }

  private async readCatalog(tx: Tx, scope: SaleV2Scope, items: readonly PosSaleV2ItemInput[], mode: { offline: boolean; legacy: boolean }) {
    const repository = this.backend.repository;
    const catalog = await repository.catalog(tx, scope, items.map((item) => item.productId));
    const lines = items.map((item, index) => {
      const product = catalog.get(item.productId.toLowerCase());
      if (!product) throw new SaleV2Error('POS_PRODUCT_NOT_FOUND', undefined, { productId: item.productId, line: index + 1 });
      const divergence = product.priceCents - item.unitPriceCents;
      // Online: o preço cobrado é o do catálogo. Offline (D6): vale o cobrado e a divergência fica gravada (ADR-0008 §2.8). Rota
      // antiga: vale o cobrado no caixa, como ela publicou desde a F2-F1 ("o nome gravado é o do catálogo, o preço é o cobrado").
      if (!mode.offline && !mode.legacy && divergence !== 0) {
        throw new SaleV2Error('POS_PRODUCT_PRICE_MISMATCH', `O preço de ${product.name} mudou no catálogo. Atualize o carrinho e confira o valor.`, { productId: item.productId, line: index + 1 });
      }
      if (product.type !== 'produto' && item.lotId) throw new SaleV2Error('POS_SALE_INVALID', `Item ${index + 1}: serviço e kit não têm lote.`, { line: index + 1 });
      return { item, product, priceDivergenceCents: mode.offline && divergence !== 0 ? divergence : null };
    });
    const kitIds = lines.filter((line) => line.product.type === 'kit').map((line) => line.product.id);
    const components = await repository.kitComponents(tx, scope, kitIds);
    const missing = [...new Set([...components.values()].flat().map((part) => part.productId.toLowerCase()))].filter((id) => !catalog.has(id));
    if (missing.length > 0) for (const [id, row] of await repository.catalog(tx, scope, missing)) catalog.set(id, row);
    const kitParts = new Map<string, string[]>();
    const physical = new Map<string, { productId: string; lotId: string | null; qtyMilli: number }>();
    const zero: Array<Omit<RoundedToZeroComponent, 'origin'>> = [];
    const add = (productId: string, lotId: string | null, qtyMilli: number) => {
      const key = `${productId}|${lotId ?? ''}`;
      const current = physical.get(key);
      physical.set(key, current ? { ...current, qtyMilli: current.qtyMilli + qtyMilli } : { productId, lotId, qtyMilli });
    };
    for (const { item, product } of lines) {
      if (product.type === 'servico') continue;
      if (product.type === 'produto') { add(product.id, item.lotId ? item.lotId.toLowerCase() : null, item.qtyMilli); continue; }
      const parts = components.get(product.id) ?? [];
      if (parts.length === 0) throw new SaleV2Error('POS_KIT_COMPONENTS_REQUIRED', `O kit ${product.name} está sem componentes. Cadastre os componentes do kit no catálogo antes de vender.`);
      for (const part of parts) {
        const partProduct = catalog.get(part.productId.toLowerCase());
        if (!partProduct || partProduct.type !== 'produto') {
          throw new SaleV2Error('POS_KIT_COMPONENTS_REQUIRED', `O kit ${product.name} tem um componente que não é produto ativo. Corrija os componentes do kit no catálogo.`);
        }
      }
      kitParts.set(product.id, parts.map((part) => part.productId.toLowerCase()));
      const expanded = expandKitComponents({ kitProductId: product.id, qtyMilli: item.qtyMilli, components: parts.map((part) => ({ productId: part.productId.toLowerCase(), factor4: part.factor4 })), origin: { kind: 'pdv_venda', id: 'preparo' } });
      for (const component of expanded.components) add(component.productId, null, component.qtyMilli);
      for (const rounded of expanded.roundedToZero) zero.push({ kitProductId: rounded.kitProductId, componentProductId: rounded.componentProductId, qtyMilli: rounded.qtyMilli, factor4: rounded.factor4, exactQuantity: rounded.exactQuantity });
    }
    return {
      lines,
      components,
      kitParts,
      physical: [...physical.values()],
      roundedToZero: (saleId: string): RoundedToZeroComponent[] => zero.map((rounded) => ({ ...rounded, origin: { kind: 'pdv_venda', id: saleId } })),
    };
  }

  private requireOwner(ctx: SaleV2ActorContext, ownerId: string | null, action: 'create' | 'view' | 'delete' = 'create'): void {
    if (!ctx.ownerOnly || (ownerId !== null && ownerId === ctx.actorId)) return;
    if (ctx.foreignShift === 'forbidden') throw new AccessDeniedError('ACCESS_OWN_ONLY', accessDeniedMessage('ACCESS_OWN_ONLY', { resource: 'pos', action }));
    throw action === 'create' ? new SaleV2Error('POS_SHIFT_NOT_FOUND') : new SaleV2Error('POS_SALE_NOT_FOUND');
  }

  /** Correção O8 (P-D7-e): venda de turno em fechamento não é estornada (aberto, fechado e divergente seguem como antes). */
  private requireShiftNotClosing(shift: SaleV2ShiftRow | null): void {
    if (shift?.status === 'fechando') {
      throw new SaleV2Error('POS_SHIFT_CLOSING', 'O caixa desta venda está em fechamento. Cancele o fechamento antes de estornar a venda.');
    }
  }

  private shiftNotFound(ctx: SaleV2ActorContext): Error {
    return ctx.foreignShift === 'forbidden'
      ? new PosError('POS_REGISTER_REQUIRED', 'É preciso um caixa aberto para vender. Abra o caixa e tente de novo.', 409)
      : new SaleV2Error('POS_SHIFT_NOT_FOUND');
  }

  private tefContext(ctx: SaleV2ActorContext): TefActorContext {
    return { scope: ctx.scope, actorId: ctx.actorId, ownOnly: false, audit: ctx.audit ?? (async () => undefined) };
  }

  view(sale: StoredSaleV2): PosSaleV2 {
    // NFC-e pelo botão da F4 (a D3 não muda a F4); venda com pendência de estoque também emite (o fiscal não depende do estoque,
    // ADR-0008 §2.11). O espelho em Vendas é gravado depois do COMMIT: quem chama troca para "aguardando" se o espelho falhar.
    const fiscal = sale.status === 'cancelada' ? { canIssue: false, reason: 'Venda cancelada não emite NFC-e.' } : { canIssue: true };
    const { cursorAt: _cursorAt, ...visible } = sale;
    return { ...visible, fiscal };
  }

  private async run<T>(scope: SaleV2Scope, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.backend.transaction(scope, work);
    } catch (error) {
      if (error instanceof SaleV2Error) throw error;
      throw translate(error);
    }
  }
}

function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ at: createdAt, id }), 'utf8').toString('base64url');
}

function decodeCursor(value: string | undefined): { createdAt: string; id: string } | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as { at?: unknown; id?: unknown };
    if (typeof parsed.at === 'string' && !Number.isNaN(Date.parse(parsed.at)) && typeof parsed.id === 'string' && UUID.test(parsed.id)) return { createdAt: parsed.at, id: parsed.id };
  } catch {
    // cai no erro abaixo
  }
  throw new SaleV2Error('POS_SALE_INVALID', 'Cursor da lista fora do formato. Recomece a lista do início.', { field: 'cursor' });
}
