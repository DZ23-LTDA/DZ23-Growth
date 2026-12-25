/**
 * F5-B6 (ADR-0007 §2.2, §2.5 (5), §2.9 (f), §2.10): o serviço da ordem de produção.
 *
 *   create          — fora de transação: forma (produto, depósito, quantidade > 0, lote do acabado) e a impressão do corpo;
 *                     dentro: chave repetida (mesmo corpo → a mesma; outro → 409), depósito da empresa e ativo, produto com
 *                     estoque próprio, lote exigido quando o produto controla lote, a ficha VIGENTE no dia de negócio e o
 *                     retrato do consumo (multiplyQty, NBR 5891 em 3 casas, por componente; 0,000 = arredondou para zero).
 *   preview         — o disponível agora e o custo ESTIMADO (consumos ao custo médio + custo adicional informado), fora do
 *                     previewHash (que cobre o que a pessoa decide, inclusive o custo adicional).
 *   complete        — T1: a ordem `FOR UPDATE` (estado, versão, previewHash) → UMA chamada ao `post` do razão com os
 *                     `production_consume` (FEFO nos com lote; vencido não sai) e o `production_output` (valor = Σ consumos +
 *                     custo adicional, somado pelo razão; lote do acabado como lote novo) → `concluida` + trilha (T7).
 *                     Sem saldo de um componente: 409 e nada fica gravado. Mesma chave e mesmo corpo → a mesma.
 *   cancel          — T1; só rascunho; repetir devolve a mesma.
 *   reversePreview  — os movimentos da produção com o valor exato e o disponível do acabado agora.
 *   reverse         — T1 (concluída) → UMA chamada ao razão com o estorno de cada movimento (`adjustment` com
 *                     `reversesMovementId`, mesma origem): o acabado sai pelo valor exato da entrada (limitado ao valor em
 *                     estoque; a diferença fica à parte) e cada componente volta pelo valor exato do consumo → `estornada`.
 * Unidade: o chamador passa `visible(locationId)`; ordem (ou depósito) fora do alcance → 404, a mesma resposta do
 * inexistente. Uma conexão por operação (o razão recebe `tx`; nada abre outra transação dentro).
 */
import { createHash } from 'node:crypto';

import { applyOutflow } from '../../../../shared/src/inventory-math.js';
import { multiplyQty } from '../../../../shared/src/quantity.js';
import {
  InMemoryStockLedgerRepository, InventoryLedgerError, PostgresStockLedgerRepository, StockLedgerService, expandKitComponents, normalizeNewLot,
} from '../ledger/index.js';
import { InMemoryProductionRepository } from './in-memory-production.repository.js';
import { PostgresProductionRepository } from './production.repository.js';
import { InventoryProductionError, PRODUCTION_ORIGIN_KIND } from './production.types.js';
import { keyOf, productionToday } from './bom.service.js';
import { postgresBlindCounts } from '../counts/blind-counts.repository.js';
import { locationsVisibleTo } from '../counts/count.service.js';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { BlindCount } from '../counts/blind-counts.repository.js';
import type {
  LedgerAuditWriter, LedgerSqlClient, PostedMovement, RoundedToZeroComponent, StockLedgerRepository, StockMovementRequest, StoredMovementRow,
} from '../ledger/index.js';
import type { ProductionOrderRow, ProductionRepository } from './production.repository.js';
import type {
  InventoryActorContext, InventoryScope, ProductionCompleted, ProductionCreateInput, ProductionMovement, ProductionOrder, ProductionPreview,
  ProductionPreviewLine, ProductionReversePreview, ProductionReversed,
} from './production.types.js';

export interface InventoryProductionBackend<Tx> {
  repository: ProductionRepository<Tx>;
  /** Leituras de catálogo, depósito, lote, saldo da empresa e movimentos (as do razão). */
  ledgerRepository: StockLedgerRepository<Tx>;
  /** A porta do razão (o único que grava movimento e saldo). */
  ledger: StockLedgerService<Tx>;
  /** Uma transação da empresa (RLS do dz23_app). */
  transaction<T>(scope: InventoryScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Transação do banco para a trilha gravar junto; `undefined` em memória. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
  /** Dia fixo AAAA-MM-DD (vigência da ficha e FEFO), para teste. Sem ele: o dia de agora no fuso da EMPRESA (`productionToday`). */
  today?: (() => string) | undefined;
  /**
   * FIX-O13B (R2-M-02): contagens CEGAS ativas dos depósitos — com uma, a prévia e o 409 de falta de estoque de quem não aprova
   * inventário vêm sem o disponível do componente em contagem. Obrigatória (como a FIX-O12B): a memória declara "nenhuma"; se
   * faltar mesmo assim, a rota esconde de quem não aprova (falha fechada).
   */
  blindCounts(tx: Tx, scope: InventoryScope, locationIds: readonly string[]): Promise<BlindCount[]>;
}

export interface ProductionAccess {
  /** O depósito está ao alcance da pessoa (empresa e unidades dela). OBRIGATÓRIO (FIX-F5-O4, B2): sem ele, nada é visível. */
  visible: (locationId: string) => boolean;
}

/**
 * Recorte da CONCLUSÃO da ordem: o de sempre mais a conferência da contagem cega, OBRIGATÓRIA (T-O14-01, TRIAGEM-O14: sem ela a
 * conclusão de quem não aprova inventário passaria por cima da recusa do Ruling R-O14B-01, falha aberta). Quem não precisa
 * conferir (teste, composição interna) passa `async () => undefined` EXPLÍCITO.
 */
export interface ProductionCompleteAccess extends ProductionAccess {
  /**
   * FIX-O14B (R3-B-03, Ruling R-O14B-01): conferência da conclusão, na MESMA transação, depois da trava da ordem e ANTES de
   * gravar — lança para recusar (a rota recusa a quem não aprova inventário componente ou acabado em contagem cega no depósito
   * da ordem).
   */
  beforePost: (tx: unknown, touched: ReadonlyArray<{ locationId: string; productIds: string[] }>) => Promise<void>;
}

/** T-O14-01: sem a conferência a conclusão não roda (falha fechada também para quem chama sem o tipo, como JavaScript). */
function requireBeforePost(access: { beforePost?: unknown } | undefined): void {
  if (typeof access?.beforePost !== 'function') {
    throw new Error('A conclusão exige a conferência da contagem cega (beforePost); quem não precisa conferir passa async () => undefined.');
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const HASH = /^[0-9a-f]{64}$/u;
const MAX_QTY_MILLI = 999_999_999_999_999;

const invalid = (message: string) => new InventoryProductionError('PRODUCTION_ORDER_INVALID', message);
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

type NormalizedCreate = {
  productId: string;
  locationId: string;
  qtyMilli: number;
  outputLot: { code: string; expiresOn: string | null; manufacturedOn: string | null } | null;
  reason: string | null;
};

function normalizeCreate(input: ProductionCreateInput): NormalizedCreate {
  if (!input || typeof input !== 'object') throw invalid('envie o produto, o depósito e a quantidade.');
  if (!UUID.test(input.productId ?? '')) throw invalid('produto: use o id (UUID) do item ou da variação do catálogo.');
  if (!UUID.test(input.locationId ?? '')) throw invalid('depósito: use o id (UUID) do depósito.');
  if (typeof input.qtyMilli !== 'number' || !Number.isSafeInteger(input.qtyMilli) || input.qtyMilli <= 0 || input.qtyMilli > MAX_QTY_MILLI) {
    throw invalid('quantidade: milésimos inteiros maiores que zero.');
  }
  if (input.reason !== undefined && input.reason !== null && (typeof input.reason !== 'string' || input.reason.length > 500)) throw invalid('motivo: até 500 caracteres.');
  const productId = input.productId.toLowerCase();
  let outputLot: NormalizedCreate['outputLot'] = null;
  if (input.outputLot !== undefined && input.outputLot !== null) {
    const lot = normalizeNewLot(productId, {
      code: input.outputLot.code, ...(input.outputLot.expiresOn ? { expiresOn: input.outputLot.expiresOn } : {}),
      ...(input.outputLot.manufacturedOn ? { manufacturedOn: input.outputLot.manufacturedOn } : {}),
    });
    outputLot = { code: lot.code, expiresOn: lot.expiresOn, manufacturedOn: lot.manufacturedOn };
  }
  const reason = typeof input.reason === 'string' && input.reason.trim() !== '' ? input.reason.trim() : null;
  return { productId, locationId: input.locationId.toLowerCase(), qtyMilli: input.qtyMilli, outputLot, reason };
}

/** Impressão do corpo da criação (o motivo é texto de exibição e fica fora). */
function createFingerprint(input: NormalizedCreate): string {
  return sha(['inventory-production-create:v1', input.productId, input.locationId, input.qtyMilli,
    input.outputLot ? [input.outputLot.code, input.outputLot.expiresOn, input.outputLot.manufacturedOn] : null]);
}

function extraCostOf(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw invalid('custo adicional (extraCostCents): centavos inteiros maiores ou iguais a zero.');
  return value;
}

/**
 * previewHash da conclusão (ADR-0007 §2.10, R-F5-04): só o que a pessoa decide — ordem e versão, estado, produto, ficha,
 * depósito, quantidade, lote do acabado, linhas (componente, fator, consumo) e o custo adicional INFORMADO. O custo dos
 * consumos e do acabado (estimado ao custo médio) fica FORA: uma venda no meio não invalida a prévia.
 */
export function productionPreviewHash(order: Pick<ProductionOrder, 'id' | 'version' | 'status' | 'productId' | 'bomId' | 'locationId' | 'qtyMilli' | 'outputLot' | 'items'>, extraCostCents: number): string {
  const items = [...order.items].sort((left, right) => left.lineNo - right.lineNo).map((item) => [item.id, item.lineNo, item.productId, item.factor4, item.qtyMilli]);
  return sha(['inventory-production:v1', order.id, order.version, order.status, order.productId, order.bomId, order.locationId, order.qtyMilli,
    order.outputLot ? [order.outputLot.code, order.outputLot.expiresOn, order.outputLot.manufacturedOn] : null, items, extraCostCents]);
}

/** previewHash do estorno: ordem, versão, estado e os movimentos que serão desfeitos (os valores são os gravados). */
export function productionReversePreviewHash(order: Pick<ProductionOrder, 'id' | 'version' | 'status'>, movementIds: readonly string[]): string {
  return sha(['inventory-production-reverse:v1', order.id, order.version, order.status, [...movementIds].sort()]);
}

export const productionConsumeEffectKey = (orderId: string, itemId: string) => `${PRODUCTION_ORIGIN_KIND}:${orderId}:${itemId}`;
export const productionOutputEffectKey = (orderId: string) => `${PRODUCTION_ORIGIN_KIND}:${orderId}:acabado`;
export const productionReverseEffectKey = (orderId: string, movementId: string) => `${PRODUCTION_ORIGIN_KIND}:${orderId}:estorno:${movementId}`;

/** A ordem como a API devolve (sem as chaves e as impressões dos pedidos). */
export function toProductionOrder(row: ProductionOrderRow): ProductionOrder {
  const {
    idempotencyKey: _key, requestSha256: _sha, completeIdempotencyKey: _complete, completeRequestSha256: _completeSha, reverseIdempotencyKey: _reverse,
    reverseRequestSha256: _reverseSha, ...order
  } = row;
  return order;
}

/** Os componentes que arredondaram para 0,000 (trilha `inventory.component.rounded_to_zero`, ADR-0007 §2.2). */
function roundedToZeroOf(order: ProductionOrder): RoundedToZeroComponent[] {
  return expandKitComponents({
    kitProductId: order.productId, qtyMilli: order.qtyMilli,
    components: order.items.filter((item) => item.roundedToZero).map((item) => ({ productId: item.productId, factor4: item.factor4 })),
    origin: { kind: PRODUCTION_ORIGIN_KIND, id: order.id },
  }).roundedToZero.map((component) => ({ ...component, origin: { kind: PRODUCTION_ORIGIN_KIND, id: order.id, lineId: order.items.find((item) => item.productId === component.componentProductId)!.id } }));
}

/** Os pedidos ao razão: consumo de cada componente (na ordem das linhas) e, por último, o acabado da mesma origem. */
export function productionMovementRequests(order: ProductionOrder, extraCostCents: number): StockMovementRequest[] {
  const reason = order.reason ? `Produção: ${order.reason}` : 'Produção pela ficha técnica';
  const consumes = [...order.items].sort((left, right) => left.lineNo - right.lineNo).filter((item) => item.qtyMilli > 0).map((item) => ({
    kind: 'production_consume' as const, productId: item.productId, locationId: order.locationId, lotId: null, qtyMilli: item.qtyMilli,
    origin: { kind: PRODUCTION_ORIGIN_KIND, id: order.id, lineId: item.id }, effectKey: productionConsumeEffectKey(order.id, item.id), reason,
  }));
  const output: StockMovementRequest = {
    kind: 'production_output', productId: order.productId, locationId: order.locationId, lotId: null,
    ...(order.outputLot ? {
      newLot: {
        code: order.outputLot.code, ...(order.outputLot.expiresOn ? { expiresOn: order.outputLot.expiresOn } : {}),
        ...(order.outputLot.manufacturedOn ? { manufacturedOn: order.outputLot.manufacturedOn } : {}),
      },
    } : {}),
    qtyMilli: order.qtyMilli, valueCents: extraCostCents, origin: { kind: PRODUCTION_ORIGIN_KIND, id: order.id, lineId: 'acabado' },
    effectKey: productionOutputEffectKey(order.id), reason,
  };
  return [...consumes, output];
}

function toMovement(movement: PostedMovement | StoredMovementRow, itemId: string | null): ProductionMovement {
  return {
    id: movement.id, kind: movement.kind, itemId, productId: movement.productId, locationId: movement.locationId ?? '', lotId: movement.lotId,
    qtyMilli: Math.abs(movement.qtyMilli), valueCents: Math.abs(movement.valueCents),
  };
}

export class InventoryProductionService<Tx> {
  constructor(private readonly backend: InventoryProductionBackend<Tx>) {}

  async create(ctx: InventoryActorContext, input: ProductionCreateInput, idempotencyKey: string, access: ProductionAccess): Promise<{ order: ProductionOrder; replayed: boolean }> {
    const key = keyOf(idempotencyKey, invalid);
    const normalized = normalizeCreate(input);
    const fingerprint = createFingerprint(normalized);
    const visible = locationsVisibleTo(access);
    // Depósito fora do alcance da pessoa: a mesma resposta do inexistente (não revela que existe).
    if (!visible(normalized.locationId)) throw new InventoryLedgerError('INVENTORY_LOCATION_NOT_FOUND');
    try {
      return await this.backend.transaction(ctx.scope, async (tx) => {
        const earlier = await this.backend.repository.findOrderByIdempotencyKey(tx, ctx.scope, key);
        if (earlier) return this.replayCreate(earlier, fingerprint, visible);
        const today = await productionToday(this.backend, tx, ctx.scope);
        const locations = await this.backend.ledgerRepository.loadLocations(tx, ctx.scope, [normalized.locationId]);
        const location = locations.get(normalized.locationId);
        if (!location) throw new InventoryLedgerError('INVENTORY_LOCATION_NOT_FOUND', undefined, { locationId: normalized.locationId });
        if (!location.active) {
          throw new InventoryLedgerError('INVENTORY_LOCATION_INACTIVE', `O depósito ${location.code} está desativado e não movimenta estoque. Ative o depósito ou escolha outro.`,
            { locationId: normalized.locationId });
        }
        const finished = (await this.backend.ledgerRepository.loadProducts(tx, ctx.scope, [normalized.productId])).get(normalized.productId);
        if (!finished) throw new InventoryLedgerError('INVENTORY_PRODUCT_NOT_FOUND', undefined, { productId: normalized.productId });
        if (finished.type !== 'produto') throw new InventoryLedgerError('INVENTORY_PRODUCT_NOT_STOCKABLE', undefined, { productId: normalized.productId });
        if (finished.tracksLots && !normalized.outputLot) throw new InventoryLedgerError('INVENTORY_LOT_REQUIRED', 'Este produto controla lote: informe o lote do acabado (código e, se exigir, a validade).');
        if (!finished.tracksLots && normalized.outputLot) throw new InventoryLedgerError('INVENTORY_LOT_NOT_TRACKED', 'Este produto não controla lote: crie a ordem sem lote do acabado.');
        if (finished.tracksExpiry && normalized.outputLot && normalized.outputLot.expiresOn === null) throw new InventoryLedgerError('INVENTORY_LOT_EXPIRY_REQUIRED', 'Este produto controla validade: informe a validade do lote do acabado.');
        const bom = await this.backend.repository.vigentBom(tx, ctx.scope, normalized.productId, today);
        if (!bom) throw new InventoryProductionError('PRODUCTION_BOM_MISSING', undefined, { productId: normalized.productId, date: today });
        const components = await this.backend.ledgerRepository.loadProducts(tx, ctx.scope, bom.items.map((item) => item.productId));
        const items = bom.items.map((item) => {
          const component = components.get(item.productId);
          if (!component) throw new InventoryLedgerError('INVENTORY_PRODUCT_NOT_FOUND', undefined, { productId: item.productId });
          if (component.type !== 'produto') throw new InventoryLedgerError('INVENTORY_PRODUCT_NOT_STOCKABLE', undefined, { productId: item.productId });
          // ADR-0007 §2.2: consumo = multiplyQty(quantidade, fator4), NBR 5891 em 3 casas, por componente e por operação.
          return { lineNo: item.lineNo, productId: component.productId, itemId: component.itemId, variantId: component.variantId, factor4: item.factor4,
            qtyMilli: multiplyQty(normalized.qtyMilli, item.factor4) };
        });
        const id = await this.backend.repository.insertOrder(tx, ctx.scope, ctx.actorId, {
          productId: finished.productId, itemId: finished.itemId, variantId: finished.variantId, bomId: bom.id, locationId: normalized.locationId,
          qtyMilli: normalized.qtyMilli, outputLot: normalized.outputLot, reason: normalized.reason, idempotencyKey: key, requestSha256: fingerprint, items,
        });
        const stored = (await this.backend.repository.getOrder(tx, ctx.scope, id))!;
        await ctx.audit({
          action: 'inventory.production.create', resource: 'production_orders', recordId: id,
          summary: `Ordem de produção em rascunho pela ficha versão ${bom.version}, com ${items.length} componente(s).`,
          after: {
            productId: stored.productId, bomId: bom.id, bomVersion: bom.version, locationId: stored.locationId, qtyMilli: stored.qtyMilli, outputLot: stored.outputLot,
            items: stored.items.map((item) => ({ productId: item.productId, factor4: item.factor4, qtyMilli: item.qtyMilli, roundedToZero: item.roundedToZero })),
          },
        }, this.backend.auditTransaction(tx));
        return { order: toProductionOrder(stored), replayed: false };
      });
    } catch (error) {
      const translated = this.backend.repository.translateError(error);
      if (translated instanceof InventoryLedgerError && translated.code === 'INVENTORY_CONCURRENT_UPDATE') {
        const earlier = await this.backend.transaction(ctx.scope, (tx) => this.backend.repository.findOrderByIdempotencyKey(tx, ctx.scope, key));
        if (earlier) return this.replayCreate(earlier, fingerprint, visible);
      }
      throw translated;
    }
  }

  async get(scope: InventoryScope, id: string, access: ProductionAccess): Promise<ProductionOrder> {
    return this.backend.transaction(scope, async (tx) => toProductionOrder(await this.visibleOrder(tx, scope, id, access, false)));
  }

  async list(scope: InventoryScope, filter: { locationIds: readonly string[]; status?: ProductionOrder['status']; limit: number; offset: number }): Promise<{ items: ProductionOrder[]; total: number }> {
    const result = await this.backend.transaction(scope, (tx) => this.backend.repository.listOrders(tx, scope, filter));
    return { items: result.rows.map(toProductionOrder), total: result.total };
  }

  async preview(scope: InventoryScope, id: string, input: { extraCostCents: number }, access: ProductionAccess): Promise<ProductionPreview> {
    const extraCostCents = extraCostOf(input?.extraCostCents);
    return this.backend.transaction(scope, async (tx) => {
      const row = await this.visibleOrder(tx, scope, id, access, false);
      if (row.status !== 'rascunho') throw new InventoryProductionError('PRODUCTION_ORDER_STATE', undefined, { status: row.status });
      const consuming = row.items.filter((item) => item.qtyMilli > 0);
      const available = consuming.length > 0
        ? await this.backend.ledger.available(tx, scope, consuming.map((item) => ({ productId: item.productId, locationId: row.locationId, lotId: null })))
        : new Map<string, number>();
      const lines: ProductionPreviewLine[] = [];
      for (const item of [...row.items].sort((left, right) => left.lineNo - right.lineNo)) {
        const position = await this.backend.ledger.position(tx, scope, item.productId);
        const availableQtyMilli = item.qtyMilli > 0 ? available.get(`${item.productId}|${row.locationId}|`) ?? 0 : 0;
        // Estimativa ao custo médio atual (a conclusão recalcula sob trava e devolve o real).
        const estimatedValueCents = item.qtyMilli === 0 ? 0 : item.qtyMilli <= position.qtyMilli ? applyOutflow(position, item.qtyMilli).valueCents : null;
        lines.push({ itemId: item.id, lineNo: item.lineNo, productId: item.productId, qtyMilli: item.qtyMilli, roundedToZero: item.roundedToZero, availableQtyMilli,
          sufficient: availableQtyMilli >= item.qtyMilli, estimatedValueCents });
      }
      const estimatedConsumedValueCents = lines.reduce((sum, line) => sum + (line.estimatedValueCents ?? 0), 0);
      return {
        order: toProductionOrder(row), lines, extraCostCents, estimatedConsumedValueCents, estimatedOutputValueCents: estimatedConsumedValueCents + extraCostCents,
        sufficient: lines.every((line) => line.sufficient), previewHash: productionPreviewHash(row, extraCostCents),
      };
    });
  }

  /** O contrato do plano: `complete(ctx, orderId, { previewHash, idempotencyKey, extraCostCents })` (T1 = a ordem de produção). */
  async complete(
    ctx: InventoryActorContext,
    id: string,
    input: { previewHash: string; idempotencyKey: string; extraCostCents: number },
    access: ProductionCompleteAccess,
  ): Promise<ProductionCompleted> {
    requireBeforePost(access);
    const key = keyOf(input?.idempotencyKey, invalid);
    if (typeof input.previewHash !== 'string' || !HASH.test(input.previewHash)) throw invalid('previewHash: use o valor da prévia.');
    const extraCostCents = extraCostOf(input.extraCostCents);
    const requestSha = sha(['inventory-production-complete:v1', input.previewHash, extraCostCents]);
    try {
      return await this.backend.transaction(ctx.scope, async (tx) => {
        // T1: o documento de origem, antes de qualquer linha de estoque.
        const row = await this.visibleOrder(tx, ctx.scope, id, access, true);
        if (row.completeIdempotencyKey === key) {
          // Repetição: só vale com o MESMO corpo (mesma prévia e mesmo custo adicional); outro corpo com a mesma chave → 409.
          if (row.completeRequestSha256 !== requestSha) throw new InventoryProductionError('PRODUCTION_IDEMPOTENCY_CONFLICT');
          return { order: toProductionOrder(row), movements: [], replayed: true };
        }
        if (row.status !== 'rascunho') throw new InventoryProductionError('PRODUCTION_ORDER_STATE', undefined, { status: row.status });
        if (productionPreviewHash(row, extraCostCents) !== input.previewHash) {
          throw new InventoryLedgerError('INVENTORY_PREVIEW_STALE', 'A ordem de produção mudou depois da prévia. Abra a prévia de novo e confirme com os dados atuais.');
        }
        await access.beforePost(tx, [{ locationId: row.locationId, productIds: [row.productId, ...row.items.map((item) => item.productId)] }]);
        // T2 → T5 e T7 (movimentos) dentro do post; consumos e acabado na MESMA chamada (ADR-0007 §2.9 (f)).
        const requests = productionMovementRequests(row, extraCostCents);
        const posted = await this.backend.ledger.post(tx, ctx.scope, ctx.actorId, requests, { audit: this.ledgerAudit(ctx), roundedToZero: roundedToZeroOf(row) });
        const consumed = posted.filter((movement) => movement.kind === 'production_consume').reduce((sum, movement) => sum + movement.valueCents, 0);
        const output = posted.filter((movement) => movement.kind === 'production_output').reduce((sum, movement) => sum + movement.valueCents, 0);
        if (output !== consumed + extraCostCents) {
          throw new InventoryLedgerError('INVENTORY_LEDGER_INCONSISTENT', 'O acabado não recebeu a soma dos consumos e do custo adicional. Nada foi gravado; acione o suporte.');
        }
        await this.backend.repository.markCompleted(tx, ctx.scope, ctx.actorId, row.id, {
          version: row.version + 1, idempotencyKey: key, requestSha256: requestSha, extraCostCents, consumedValueCents: consumed, outputValueCents: output,
        });
        const stored = (await this.backend.repository.getOrder(tx, ctx.scope, row.id))!;
        await ctx.audit({
          action: 'inventory.production.complete', resource: 'production_orders', recordId: row.id,
          summary: `Produção concluída: ${posted.length - 1} consumo(s) e a entrada do acabado pela soma dos consumos e do custo adicional.`,
          before: { status: 'rascunho', version: row.version },
          after: {
            status: 'concluida', version: stored.version, extraCostCents, consumedValueCents: consumed, outputValueCents: output,
            movements: posted.map((movement) => movement.id),
          },
        }, this.backend.auditTransaction(tx));
        return { order: toProductionOrder(stored), movements: posted.map((movement) => toMovement(movement, itemOfRequest(requests[movement.requestIndex]!))), replayed: false };
      });
    } catch (error) {
      throw this.backend.repository.translateError(error);
    }
  }

  async cancel(ctx: InventoryActorContext, id: string, reason: string, access: ProductionAccess): Promise<{ order: ProductionOrder; replayed: boolean }> {
    if (typeof reason !== 'string' || reason.trim() === '' || reason.length > 500) throw invalid('motivo do cancelamento: de 1 a 500 caracteres.');
    try {
      return await this.backend.transaction(ctx.scope, async (tx) => {
        const row = await this.visibleOrder(tx, ctx.scope, id, access, true);
        if (row.status === 'cancelada') return { order: toProductionOrder(row), replayed: true };
        if (row.status !== 'rascunho') throw new InventoryProductionError('PRODUCTION_ORDER_STATE', undefined, { status: row.status });
        await this.backend.repository.markCancelled(tx, ctx.scope, ctx.actorId, row.id, { version: row.version + 1, reason: reason.trim() });
        const stored = (await this.backend.repository.getOrder(tx, ctx.scope, row.id))!;
        await ctx.audit({
          action: 'inventory.production.cancel', resource: 'production_orders', recordId: row.id, summary: 'Ordem de produção em rascunho cancelada; nada saiu do estoque.',
          before: { status: 'rascunho' }, after: { status: 'cancelada', reason: reason.trim() },
        }, this.backend.auditTransaction(tx));
        return { order: toProductionOrder(stored), replayed: false };
      });
    } catch (error) {
      throw this.backend.repository.translateError(error);
    }
  }

  async reversePreview(scope: InventoryScope, id: string, access: ProductionAccess): Promise<ProductionReversePreview> {
    return this.backend.transaction(scope, async (tx) => {
      const row = await this.visibleOrder(tx, scope, id, access, false);
      if (row.status !== 'concluida') throw new InventoryProductionError('PRODUCTION_ORDER_STATE', undefined, { status: row.status });
      const movements = await this.producedMovements(tx, scope, row);
      const outputs = movements.filter((movement) => movement.kind === 'production_output');
      const available = await this.backend.ledger.available(tx, scope, outputs.map((movement) => ({ productId: movement.productId, locationId: movement.locationId!, lotId: movement.lotId })));
      const outputAvailableQtyMilli = outputs.reduce((sum, movement) => sum + (available.get(`${movement.productId}|${movement.locationId}|${movement.lotId ?? ''}`) ?? 0), 0);
      const outputQty = outputs.reduce((sum, movement) => sum + Math.abs(movement.qtyMilli), 0);
      return {
        order: toProductionOrder(row), movements: movements.map((movement) => toMovement(movement, itemOfOrigin(movement))), outputAvailableQtyMilli,
        sufficient: outputAvailableQtyMilli >= outputQty, previewHash: productionReversePreviewHash(row, movements.map((movement) => movement.id)),
      };
    });
  }

  /** Estorno da produção concluída pelo valor exato, uma vez só (estado + `reverses_movement_id` único no razão). */
  async reverse(
    ctx: InventoryActorContext,
    id: string,
    input: { previewHash: string; idempotencyKey: string; reason: string },
    access: ProductionAccess,
  ): Promise<ProductionReversed> {
    const key = keyOf(input?.idempotencyKey, invalid);
    if (typeof input.previewHash !== 'string' || !HASH.test(input.previewHash)) throw invalid('previewHash: use o valor da prévia do estorno.');
    if (typeof input.reason !== 'string' || input.reason.trim() === '' || input.reason.length > 500) throw invalid('motivo do estorno: de 1 a 500 caracteres.');
    const reason = input.reason.trim();
    // FIX-F5-O4 (B3): o motivo é decisão da pessoa e entra na impressão (mesma chave com outro motivo → 409).
    const requestSha = sha(['inventory-production-reverse:v2', input.previewHash, reason]);
    try {
      return await this.backend.transaction(ctx.scope, async (tx) => {
        const row = await this.visibleOrder(tx, ctx.scope, id, access, true);
        if (row.reverseIdempotencyKey === key) {
          if (row.reverseRequestSha256 !== requestSha) throw new InventoryProductionError('PRODUCTION_IDEMPOTENCY_CONFLICT');
          return { order: toProductionOrder(row), movements: [], replayed: true };
        }
        if (row.status !== 'concluida') throw new InventoryProductionError('PRODUCTION_ORDER_STATE', undefined, { status: row.status });
        const movements = await this.producedMovements(tx, ctx.scope, row);
        if (productionReversePreviewHash(row, movements.map((movement) => movement.id)) !== input.previewHash) {
          throw new InventoryLedgerError('INVENTORY_PREVIEW_STALE', 'A ordem de produção mudou depois da prévia do estorno. Abra a prévia de novo e confirme.');
        }
        // O acabado sai primeiro (se não houver o bastante, nada volta); depois cada componente volta pelo valor exato.
        const ordered = [...movements.filter((movement) => movement.kind === 'production_output'), ...movements.filter((movement) => movement.kind === 'production_consume')];
        const requests: StockMovementRequest[] = ordered.map((movement) => ({
          kind: 'adjustment', productId: movement.productId, locationId: movement.locationId!, lotId: movement.lotId, qtyMilli: Math.abs(movement.qtyMilli),
          reversesMovementId: movement.id, origin: { kind: PRODUCTION_ORIGIN_KIND, id: row.id, lineId: `estorno:${movement.id}` },
          effectKey: productionReverseEffectKey(row.id, movement.id), reason: `Estorno da produção: ${reason}`,
        }));
        const posted = await this.backend.ledger.post(tx, ctx.scope, ctx.actorId, requests);
        const outputValue = posted.filter((movement) => ordered[movement.requestIndex]!.kind === 'production_output').reduce((sum, movement) => sum + movement.valueCents, 0);
        const difference = posted.filter((movement) => ordered[movement.requestIndex]!.kind === 'production_output').reduce((sum, movement) => sum + movement.costDifferenceCents, 0);
        const consumedBack = posted.filter((movement) => ordered[movement.requestIndex]!.kind === 'production_consume').reduce((sum, movement) => sum + movement.valueCents, 0);
        if (consumedBack !== row.consumedValueCents) {
          throw new InventoryLedgerError('INVENTORY_LEDGER_INCONSISTENT', 'Os componentes não voltaram pelo valor exato do consumo. Nada foi gravado; acione o suporte.');
        }
        await this.backend.repository.markReversed(tx, ctx.scope, ctx.actorId, row.id, {
          version: row.version + 1, idempotencyKey: key, requestSha256: requestSha, reason, outputValueCents: outputValue, consumedValueCents: consumedBack,
          costDifferenceCents: difference,
        });
        const stored = (await this.backend.repository.getOrder(tx, ctx.scope, row.id))!;
        await ctx.audit({
          action: 'inventory.production.reverse', resource: 'production_orders', recordId: row.id,
          summary: 'Produção estornada: o acabado saiu pelo valor da entrada e os componentes voltaram pelo valor exato do consumo.',
          before: { status: 'concluida', version: row.version },
          after: {
            status: 'estornada', version: stored.version, reason, reversedOutputValueCents: outputValue, reversedConsumedValueCents: consumedBack, costDifferenceCents: difference,
            movements: posted.map((movement) => movement.id),
          },
        }, this.backend.auditTransaction(tx));
        return {
          order: toProductionOrder(stored),
          movements: posted.map((movement) => toMovement(movement, itemOfOrigin(ordered[movement.requestIndex]!))),
          replayed: false,
        };
      });
    } catch (error) {
      throw this.backend.repository.translateError(error);
    }
  }

  /** A trilha do razão (componente zerado) grava na MESMA transação, pelo escritor da rota. */
  private ledgerAudit(ctx: InventoryActorContext): LedgerAuditWriter<Tx> {
    return (event, tx) => ctx.audit(event, this.backend.auditTransaction(tx));
  }

  /** Os movimentos que a conclusão gravou (consumos — com o FEFO repartido — e o acabado), pela chave de efeito. */
  private async producedMovements(tx: Tx, scope: InventoryScope, order: ProductionOrderRow): Promise<StoredMovementRow[]> {
    const keys = [...order.items.filter((item) => item.qtyMilli > 0).map((item) => productionConsumeEffectKey(order.id, item.id)), productionOutputEffectKey(order.id)];
    const rows = await this.backend.ledgerRepository.findMovementsByEffectKeys(tx, scope, keys);
    const lineOf = new Map(order.items.map((item) => [item.id, item.lineNo]));
    return rows.filter((row) => row.originKind === PRODUCTION_ORIGIN_KIND && row.originId === order.id && row.reversesMovementId === null)
      .sort((left, right) => {
        const leftLine = left.kind === 'production_output' ? Number.MAX_SAFE_INTEGER : lineOf.get(left.originLineId ?? '') ?? 0;
        const rightLine = right.kind === 'production_output' ? Number.MAX_SAFE_INTEGER : lineOf.get(right.originLineId ?? '') ?? 0;
        return leftLine !== rightLine ? leftLine - rightLine : (left.effectKey ?? '') < (right.effectKey ?? '') ? -1 : (left.effectKey ?? '') > (right.effectKey ?? '') ? 1 : left.id < right.id ? -1 : 1;
      });
  }

  private replayCreate(earlier: ProductionOrderRow, fingerprint: string, visible: (locationId: string) => boolean): { order: ProductionOrder; replayed: boolean } {
    if (!visible(earlier.locationId) || earlier.requestSha256 !== fingerprint) throw new InventoryProductionError('PRODUCTION_IDEMPOTENCY_CONFLICT');
    return { order: toProductionOrder(earlier), replayed: true };
  }

  /** A ordem (com ou sem T1), visível pela unidade do depósito; senão 404 igual ao inexistente. */
  private async visibleOrder(tx: Tx, scope: InventoryScope, id: string, access: ProductionAccess, lock: boolean): Promise<ProductionOrderRow> {
    const row = UUID.test(id) ? (lock ? await this.backend.repository.lockOrder(tx, scope, id.toLowerCase()) : await this.backend.repository.getOrder(tx, scope, id.toLowerCase())) : null;
    const visible = locationsVisibleTo(access);
    if (!row || !visible(row.locationId)) throw new InventoryProductionError('PRODUCTION_ORDER_NOT_FOUND');
    return row;
  }
}

function itemOfRequest(request: StockMovementRequest): string | null {
  return request.kind === 'production_consume' ? request.origin.lineId ?? null : null;
}

/** A linha da ordem de um movimento de consumo gravado (o acabado não tem linha). */
function itemOfOrigin(movement: StoredMovementRow): string | null {
  return movement.kind === 'production_consume' ? movement.originLineId : null;
}

/* ------------------------------------------------------------------------------------------------
 * Backends
 * ---------------------------------------------------------------------------------------------- */

/** `today` só para teste; em produção o dia é o de agora no fuso da empresa. */
export function postgresProductionBackend(database: DatabaseService, today?: () => string): InventoryProductionBackend<LedgerSqlClient> {
  const ledgerRepository = new PostgresStockLedgerRepository();
  return {
    repository: new PostgresProductionRepository(),
    ledgerRepository,
    ledger: new StockLedgerService<LedgerSqlClient>(ledgerRepository, today ? { today } : {}),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx as DatabaseTransaction,
    ...(today ? { today } : {}),
    blindCounts: postgresBlindCounts,
  };
}

export type InMemoryProductionBackend = InventoryProductionBackend<unknown> & { memory: InMemoryStockLedgerRepository; production: InMemoryProductionRepository };

/** Razão, fichas e ordens em memória numa transação só (desfaz tudo se falhar). */
export function inMemoryProductionBackend(memory = new InMemoryStockLedgerRepository(), today = () => '2026-12-13'): InMemoryProductionBackend {
  const production = new InMemoryProductionRepository();
  return {
    repository: production,
    ledgerRepository: memory,
    ledger: new StockLedgerService<unknown>(memory, { today }),
    async transaction(_scope, work) {
      const snapshot = production.snapshot();
      try {
        return await memory.transaction(work);
      } catch (error) {
        production.restore(snapshot);
        throw error;
      }
    },
    auditTransaction: () => undefined,
    today,
    // Em memória não há contagem cega (o teste que precisa dela injeta a sua): declarado, não omitido (FIX-O13B).
    blindCounts: async () => [],
    memory,
    production,
  };
}
