/**
 * F5-B5 (plano: Tarefa B5; ADR-0007 §2.6 (2), §2.9 T1, §2.10; R-F5-04): o serviço do inventário.
 *
 *   open        — fora: forma do pedido e a impressão do corpo; dentro: chave repetida (mesmo corpo → o mesmo; outro → 409),
 *                 depósito da empresa e ativo, um inventário ativo por depósito, RETRATO do saldo + MARCA do razão.
 *   recordCount — T1 (o inventário `FOR UPDATE`); cada item: produto, recorte, lote/validade; a segunda pessoa no mesmo item
 *                 → 409 (recontagem é explícita, `recountOf`); a mesma pessoa com o mesmo número → repetição. Grava quem
 *                 contou, quando e a marca do razão naquele instante.
 *   close       — T1; contando → em_revisao.
 *   review      — diferença = contado − (snapshot ± movimentos do razão entre a marca da abertura e a da contagem do item);
 *                 valor ESTIMADO ao custo médio atual, FORA do previewHash (venda no meio não invalida a prévia).
 *   approve     — T1 → reconfere o previewHash → UMA chamada ao `post` do razão com os `count_adjustment` (T2…T5 e os
 *                 movimentos lá dentro; valor REAL calculado pelo razão) → aprovada + trilha (T7). Mesma chave → a mesma
 *                 resposta (replayed), sem ajustar de novo; outra chave → 409.
 *   cancel      — T1; aberta | contando | em_revisao → cancelada.
 * Unidade: o chamador passa `visible(locationId)`; depósito (ou inventário de depósito) fora do alcance → 404, a mesma resposta
 * do inexistente. Uma conexão por operação (o razão recebe `tx`; nada abre outra transação dentro).
 */
import { createHash } from 'node:crypto';

import { outflowValue, surplusValue } from '../../../../shared/src/inventory-math.js';
import { MAX_QTY_MILLI } from '../../../../shared/src/quantity.js';
import { decideAccess } from '../../access-control/access-policy.js';
import { InMemoryStockLedgerRepository, InventoryLedgerError, PostgresStockLedgerRepository, StockLedgerService, normalizeNewLot } from '../ledger/index.js';
import { PostgresCountRepository, countLineKey } from './count.repository.js';
import { InMemoryCountRepository } from './in-memory-count.repository.js';
import { COUNT_MAX_LINES, COUNT_MAX_PRODUCTS, COUNT_MAX_RECORD_ITEMS, InventoryCountError } from './count.types.js';

import type { EffectiveAccess } from '../../access-control/access.types.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { LedgerLotRow, LedgerProductRow, LedgerSqlClient, StockLedgerRepository, StockMovementRequest } from '../ledger/index.js';
import type { ApproverCandidate, CountItemRow, CountRepository, CountRow } from './count.repository.js';
import type {
  CountApproveInput, CountApproved, CountApprovedLine, CountApprovedMovement, CountLine, CountNewLot, CountOpenInput, CountRecordItem, CountReview, CountReviewLine,
  CountService, InventoryActorContext, InventoryCount, InventoryScope,
} from './count.types.js';

export interface InventoryCountBackend<Tx> {
  repository: CountRepository<Tx>;
  /** Leituras de catálogo, depósito, lote, posição e movimentos (as do razão). */
  ledgerRepository: StockLedgerRepository<Tx>;
  /** A porta do razão (o único que grava movimento e saldo). */
  ledger: StockLedgerService<Tx>;
  /** Uma transação da empresa (RLS do dz23_app). */
  transaction<T>(scope: InventoryScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Transação do banco para a trilha gravar junto; `undefined` em memória. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
}

export interface CountAccess {
  /**
   * O depósito está ao alcance da pessoa (empresa e unidades dela). OBRIGATÓRIO (FIX-F5-O4, B2): sem ele, NADA é visível
   * (falha fechada — antes o padrão era "todos").
   */
  visible: (locationId: string) => boolean;
}

/** FIX-F5-O4 (B2): o recorte do chamador; ausente ou fora do formato → nenhum depósito visível (404 igual ao inexistente). */
export function locationsVisibleTo(access: { visible?: unknown } | null | undefined): (locationId: string) => boolean {
  const visible = access?.visible;
  return typeof visible === 'function' ? (locationId: string) => (visible as (id: string) => unknown)(locationId) === true : () => false;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const HASH = /^[0-9a-f]{64}$/u;
const ORIGIN_KIND = 'contagem';
const ACTIVE = new Set(['aberta', 'contando', 'em_revisao']);

const invalid = (message: string) => new InventoryCountError('INVENTORY_COUNT_INVALID', message);

function keyOf(value: unknown, label = 'chave de envio (idempotencyKey)'): string {
  if (typeof value !== 'string' || value.trim().length < 16 || value.trim().length > 128) throw invalid(`${label}: de 16 a 128 caracteres.`);
  return value.trim();
}

type NormalizedOpen = { locationId: string; productIds: string[] | null; blind: boolean; reason: string | null };

function normalizeOpen(input: CountOpenInput): NormalizedOpen {
  if (!input || typeof input !== 'object') throw invalid('envie o depósito e se a contagem é cega.');
  if (!UUID.test(input.locationId ?? '')) throw invalid('depósito: use o id (UUID) do depósito.');
  if (typeof input.blind !== 'boolean') throw invalid('contagem cega: informe true ou false.');
  if (input.reason !== undefined && input.reason !== null && (typeof input.reason !== 'string' || input.reason.length > 500)) throw invalid('motivo: até 500 caracteres.');
  let productIds: string[] | null = null;
  if (input.productIds !== undefined && input.productIds !== null) {
    if (!Array.isArray(input.productIds) || input.productIds.length === 0 || input.productIds.length > COUNT_MAX_PRODUCTS) throw invalid(`produtos: de 1 a ${COUNT_MAX_PRODUCTS}, ou nenhum para o depósito inteiro.`);
    if (input.productIds.some((id) => typeof id !== 'string' || !UUID.test(id))) throw invalid('produtos: use os ids (UUID) dos produtos.');
    productIds = [...new Set(input.productIds.map((id) => id.toLowerCase()))].sort();
  }
  const reason = typeof input.reason === 'string' && input.reason.trim() !== '' ? input.reason.trim() : null;
  return { locationId: input.locationId.toLowerCase(), productIds, blind: input.blind, reason };
}

/** Impressão do corpo da abertura (o motivo é texto de exibição e fica fora). */
function openFingerprint(input: NormalizedOpen): string {
  return createHash('sha256').update(JSON.stringify(['inventory-count-open:v1', input.locationId, input.productIds, input.blind])).digest('hex');
}

type Chain = { base: CountItemRow; rows: CountItemRow[]; current: CountItemRow };

/** As cadeias de recontagem, na ordem das linhas-base. */
function chainsOf(row: Pick<CountRow, 'items'>): Chain[] {
  const byRecountOf = new Map(row.items.filter((item) => item.recountOf !== null).map((item) => [item.recountOf!, item] as const));
  return row.items.filter((item) => item.recountOf === null).map((base) => {
    const rows = [base];
    let current = base;
    for (let next = byRecountOf.get(current.id); next; next = byRecountOf.get(current.id)) {
      rows.push(next);
      current = next;
    }
    return { base, rows, current };
  });
}

function toLine(chain: Chain): CountLine {
  const { base, current } = chain;
  return {
    lineId: current.id, baseLineId: base.id, productId: base.productId, lotId: base.lotId, newLot: base.newLot ? { ...base.newLot } : null,
    snapshotQtyMilli: base.snapshotQtyMilli, counted: current.countedQtyMilli !== null, countedQtyMilli: current.countedQtyMilli, countedBy: current.countedBy,
    countedAt: current.countedAt, recountOf: current.recountOf, recounts: chain.rows.length - 1,
  };
}

/** O inventário como o serviço devolve (sem a chave, a impressão e a marca do razão). */
export function toCount(row: CountRow): InventoryCount {
  const {
    snapshotMark: _mark, idempotencyKey: _key, requestSha256: _sha, approveIdempotencyKey: _approveKey, approvePreviewHash: _approveHash, items: _items, ...header
  } = row;
  return { ...header, productIds: header.productIds ? [...header.productIds] : null, lines: chainsOf(row).map(toLine) };
}

export type CountCounterView = Omit<InventoryCount, 'approvedShortageCents' | 'approvedSurplusCents' | 'lines'> & {
  lines: Array<Omit<CountLine, 'snapshotQtyMilli'> & { snapshotQtyMilli?: number }>;
};

/**
 * Visão de quem conta (contagem cega): sem custo nunca; o saldo do retrato só se a contagem NÃO é cega ou depois de aprovada.
 * A rota acrescenta os valores aprovados só para quem pode ver custo (R-F5-08).
 */
export function countView(count: InventoryCount): CountCounterView {
  const { approvedShortageCents: _shortage, approvedSurplusCents: _surplus, lines, ...header } = count;
  const reveal = !count.blind || count.status === 'aprovada';
  return {
    ...header,
    lines: lines.map(({ snapshotQtyMilli, ...line }) => (reveal ? { ...line, snapshotQtyMilli } : line)),
  };
}

/**
 * previewHash (ADR-0007 §2.10, R-F5-04): só o que a pessoa decide — inventário e versão, estado, depósito e, por linha, a
 * contagem vigente (id, produto, lote, lote novo, quantidade contada) com o esperado e a diferença (que são fixos depois de
 * contado: movimento novo não entra numa marca antiga). Valores derivados do custo médio ficam FORA.
 */
export function countPreviewHash(count: Pick<InventoryCount, 'id' | 'version' | 'status' | 'locationId'>, lines: ReadonlyArray<Pick<CountReviewLine,
  'lineId' | 'productId' | 'lotId' | 'newLot' | 'countedQtyMilli' | 'expectedQtyMilli' | 'differenceMilli'>>): string {
  return createHash('sha256').update(JSON.stringify(['inventory-count:v1', count.id, count.version, count.status, count.locationId,
    lines.map((line) => [line.lineId, line.productId, line.lotId, line.newLot ? [line.newLot.code, line.newLot.expiresOn, line.newLot.manufacturedOn] : null,
      line.countedQtyMilli, line.expectedQtyMilli, line.differenceMilli])])).digest('hex');
}

/** Os pedidos ao razão, na ordem das linhas: `count_adjustment` com sentido; a linha sem diferença não vira pedido. */
export function countMovementRequests(count: { id: string; locationId: string; reason: string | null },
  lines: ReadonlyArray<{ lineId: string; productId: string; lotId: string | null; newLot: CountNewLot | null; differenceMilli: number | null }>): StockMovementRequest[] {
  return lines.flatMap((line) => {
    if (line.differenceMilli === null || line.differenceMilli === 0) return [];
    const direction = line.differenceMilli < 0 ? 'out' : 'in';
    const label = `Ajuste de inventário (${direction === 'out' ? 'falta' : 'sobra'})`;
    const newLot = line.newLot
      ? { newLot: { code: line.newLot.code, ...(line.newLot.expiresOn ? { expiresOn: line.newLot.expiresOn } : {}), ...(line.newLot.manufacturedOn ? { manufacturedOn: line.newLot.manufacturedOn } : {}) } }
      : {};
    return [{
      kind: 'count_adjustment', direction, productId: line.productId, locationId: count.locationId, lotId: line.lotId, ...newLot, qtyMilli: Math.abs(line.differenceMilli),
      origin: { kind: ORIGIN_KIND, id: count.id, lineId: line.lineId }, effectKey: `${ORIGIN_KIND}:${count.id}:${line.lineId}`,
      reason: (count.reason ? `${label}: ${count.reason}` : label).slice(0, 500),
    } satisfies StockMovementRequest];
  });
}

/**
 * Quantos candidatos têm `inventory.approve` pelo perfil efetivo (a regra do acesso, sem duplicar) E alcançam o depósito
 * (FIX-F5-O4 M1): depósito sem unidade — todos; com unidade — o dono sempre, os outros só com vínculo ATIVO nessa unidade (a
 * mesma regra das rotas: só o dono vê todas as unidades). Quem não alcança o depósito não poderia aprovar este inventário.
 */
export async function countInventoryApprovers(candidates: readonly ApproverCandidate[],
  decide: (candidate: ApproverCandidate) => Promise<{ allowed: boolean; isOwner: boolean }>, businessUnitId: string | null): Promise<number> {
  const seen = new Map<string, ApproverCandidate>();
  for (const candidate of candidates) if (!seen.has(candidate.userId) || candidate.companyRole !== null) seen.set(candidate.userId, candidate);
  let count = 0;
  for (const candidate of seen.values()) {
    const decision = await decide(candidate);
    if (decision.allowed !== true) continue;
    if (businessUnitId === null || decision.isOwner === true || candidate.businessUnitIds.includes(businessUnitId)) count += 1;
  }
  return count;
}

/**
 * Quantos usuários da empresa têm `inventory.approve` e alcançam o depósito (unidade `businessUnitId`; `null` = depósito da
 * empresa) — lido FORA da transação da aprovação: os candidatos numa transação curta e o perfil efetivo de cada um pelo
 * serviço de acesso (cada leitura na sua conexão, nenhuma aninhada).
 */
export async function inventoryApproverCount<Tx>(backend: Pick<InventoryCountBackend<Tx>, 'repository' | 'transaction'>, scope: InventoryScope,
  effectiveFor: (candidate: ApproverCandidate) => Promise<EffectiveAccess>, businessUnitId: string | null): Promise<number> {
  const candidates = await backend.transaction(scope, (tx) => backend.repository.approverCandidates(tx, scope));
  return countInventoryApprovers(candidates, async (candidate) => {
    const access = await effectiveFor(candidate);
    return { allowed: decideAccess(candidate.userId, access, { resource: 'inventory', action: 'approve' }).allowed, isOwner: access.isOwner === true };
  }, businessUnitId);
}

/** Quem contou alguma vez cada linha da revisão: a cadeia de recontagem inteira, não só a linha vigente (FIX-F5-O4 M1). */
function countersOf(row: Pick<CountRow, 'items'>): string[] {
  return [...new Set(chainsOf(row).flatMap((chain) => chain.rows.flatMap((item) => (item.countedQtyMilli !== null && item.countedBy ? [item.countedBy] : []))))].sort();
}

type PreparedItem = {
  index: number;
  productId: string;
  lotId: string | null;
  newLot: CountNewLot | null;
  qtyMilli: number;
  recountOf: string | null;
  lineKey: string;
};

export class InventoryCountService<Tx> implements CountService {
  constructor(private readonly backend: InventoryCountBackend<Tx>) {}

  async open(ctx: InventoryActorContext, input: CountOpenInput, idempotencyKey: string, access: CountAccess): Promise<{ count: InventoryCount; replayed: boolean }> {
    const key = keyOf(idempotencyKey);
    const normalized = normalizeOpen(input);
    const fingerprint = openFingerprint(normalized);
    const visible = locationsVisibleTo(access);
    // Depósito fora do alcance da pessoa: a mesma resposta do inexistente (não revela que existe).
    if (!visible(normalized.locationId)) throw new InventoryLedgerError('INVENTORY_LOCATION_NOT_FOUND');
    try {
      return await this.backend.transaction(ctx.scope, async (tx) => {
        const earlier = await this.backend.repository.findByIdempotencyKey(tx, ctx.scope, key);
        if (earlier) return this.replayOpen(earlier, fingerprint, visible);
        const location = (await this.backend.ledgerRepository.loadLocations(tx, ctx.scope, [normalized.locationId])).get(normalized.locationId);
        if (!location) throw new InventoryLedgerError('INVENTORY_LOCATION_NOT_FOUND');
        if (!location.active) throw new InventoryLedgerError('INVENTORY_LOCATION_INACTIVE', `O depósito ${location.code} está desativado. Ative o depósito antes de inventariar.`);
        const products = normalized.productIds ? await this.stockableProducts(tx, ctx.scope, normalized.productIds) : new Map<string, LedgerProductRow>();
        if (await this.backend.repository.findActiveByLocation(tx, ctx.scope, normalized.locationId)) throw new InventoryCountError('INVENTORY_COUNT_LOCATION_BUSY');
        const snapshot = await this.backend.repository.captureSnapshot(tx, ctx.scope, normalized.locationId, normalized.productIds);
        const lines = snapshot.rows.map((row) => ({ lineKey: countLineKey(row.productId, row.lotId, null), productId: row.productId, lotId: row.lotId, snapshotQtyMilli: row.onHandMilli }));
        // Produto escolhido sem linha de saldo no depósito: sem lote, entra com 0; com lote, os lotes entram quando contados.
        for (const product of products.values()) {
          if (!product.tracksLots && !lines.some((line) => line.productId === product.productId && line.lotId === null)) {
            lines.push({ lineKey: countLineKey(product.productId, null, null), productId: product.productId, lotId: null, snapshotQtyMilli: 0 });
          }
        }
        if (lines.length > COUNT_MAX_LINES) throw new InventoryCountError('INVENTORY_COUNT_TOO_LARGE', undefined, { lines: lines.length, maxLines: COUNT_MAX_LINES });
        const id = await this.backend.repository.insert(tx, ctx.scope, ctx.actorId, {
          ...normalized, snapshotMark: snapshot.mark, idempotencyKey: key, requestSha256: fingerprint, lines,
        });
        const stored = (await this.backend.repository.get(tx, ctx.scope, id))!;
        // A trilha não leva o saldo do retrato (a contagem cega continuaria cega para quem lê a auditoria).
        await ctx.audit({
          action: 'inventory.count.open', resource: 'inventory_counts', recordId: id,
          summary: normalized.blind ? 'Inventário aberto com contagem cega; retrato do saldo gravado.' : 'Inventário aberto; retrato do saldo gravado.',
          after: { locationId: normalized.locationId, blind: normalized.blind, productIds: normalized.productIds, reason: normalized.reason, lines: lines.length },
        }, this.backend.auditTransaction(tx));
        return { count: toCount(stored), replayed: false };
      });
    } catch (error) {
      const translated = this.backend.repository.translateError(error);
      // Corrida da mesma chave (índice único): a outra transação gravou; relê e devolve o mesmo (ou 409 se outro corpo).
      if (translated instanceof InventoryLedgerError && translated.code === 'INVENTORY_CONCURRENT_UPDATE') {
        const earlier = await this.backend.transaction(ctx.scope, (tx) => this.backend.repository.findByIdempotencyKey(tx, ctx.scope, key));
        if (earlier) return this.replayOpen(earlier, fingerprint, visible);
      }
      throw translated;
    }
  }

  async get(scope: InventoryScope, id: string, access: CountAccess): Promise<InventoryCount> {
    return this.backend.transaction(scope, async (tx) => toCount(await this.visibleCount(tx, scope, id, access, false)));
  }

  async list(scope: InventoryScope, filter: { locationIds: readonly string[]; status?: InventoryCount['status']; limit: number; offset: number }): Promise<{ items: InventoryCount[]; total: number }> {
    if (filter.locationIds.length === 0) return { items: [], total: 0 };
    const result = await this.backend.transaction(scope, (tx) => this.backend.repository.list(tx, scope, filter));
    return { items: result.rows.map(toCount), total: result.total };
  }

  async recordCount(ctx: InventoryActorContext, countId: string, items: CountRecordItem[], access: CountAccess): Promise<{ count: InventoryCount; replayed: boolean }> {
    const prepared = this.prepareItems(items);
    try {
      return await this.backend.transaction(ctx.scope, async (tx) => {
        // T1: o inventário, antes de qualquer outra coisa (serializa duas pessoas contando o mesmo item).
        const row = await this.visibleCount(tx, ctx.scope, countId, access, true);
        if (!ACTIVE.has(row.status)) throw new InventoryCountError('INVENTORY_COUNT_STATE', undefined, { status: row.status });
        await this.checkItems(tx, ctx.scope, row, prepared);
        const chains = new Map(chainsOf(row).map((chain) => [chain.base.lineKey, chain] as const));
        const writes: Array<() => Promise<void>> = [];
        const recorded: Array<{ productId: string; lotId: string | null; newLot: string | null; countedQtyMilli: number; recountOf: string | null }> = [];
        for (const item of prepared) {
          const chain = chains.get(item.lineKey);
          const note = () => recorded.push({ productId: item.productId, lotId: item.lotId, newLot: item.newLot?.code ?? null, countedQtyMilli: item.qtyMilli, recountOf: item.recountOf });
          if (item.recountOf !== null) {
            const target = chain?.rows.find((candidate) => candidate.id === item.recountOf);
            if (!chain || !target) throw invalid(`item ${item.index + 1}: a recontagem aponta uma contagem de outro item.`);
            if (target.id === chain.current.id) {
              if (target.countedQtyMilli === null) throw invalid(`item ${item.index + 1}: conte o item antes de recontar.`);
              writes.push(async () => {
                await this.backend.repository.insertItem(tx, ctx.scope, ctx.actorId, {
                  countId: row.id, lineKey: item.lineKey, productId: item.productId, lotId: item.lotId, newLot: chain.base.newLot, snapshotQtyMilli: chain.base.snapshotQtyMilli,
                  countedQtyMilli: item.qtyMilli, recountOf: target.id,
                });
              });
              note();
              continue;
            }
            const next = chain.rows[chain.rows.indexOf(target) + 1]!;
            if (next.id === chain.current.id && next.countedBy === ctx.actorId && next.countedQtyMilli === item.qtyMilli) continue; // a mesma recontagem: repetição
            throw new InventoryCountError('INVENTORY_COUNT_RECOUNT_STALE', undefined, { lineId: chain.current.id });
          }
          if (!chain) {
            // Item achado na contagem (lote sem saldo na abertura, lote novo ou produto sem linha): retrato 0.
            writes.push(async () => {
              await this.backend.repository.insertItem(tx, ctx.scope, ctx.actorId, {
                countId: row.id, lineKey: item.lineKey, productId: item.productId, lotId: item.lotId, newLot: item.newLot, snapshotQtyMilli: 0, countedQtyMilli: item.qtyMilli, recountOf: null,
              });
            });
            note();
            continue;
          }
          const current = chain.current;
          if (current.countedQtyMilli === null) {
            writes.push(async () => {
              if (!(await this.backend.repository.markCounted(tx, ctx.scope, ctx.actorId, current.id, item.qtyMilli))) {
                throw new InventoryCountError('INVENTORY_COUNT_LINE_ALREADY_COUNTED', undefined, { lineId: current.id });
              }
            });
            note();
            continue;
          }
          if (current.countedBy === ctx.actorId && current.countedQtyMilli === item.qtyMilli) continue; // a mesma contagem: repetição
          // Outra pessoa (ou outro número): nada de "a última escrita vence". Diz quem e quando, nunca o número.
          throw new InventoryCountError('INVENTORY_COUNT_LINE_ALREADY_COUNTED', undefined, { lineId: current.id, countedBy: current.countedBy, countedAt: current.countedAt });
        }
        if (writes.length === 0) return { count: toCount(row), replayed: true };
        const added = prepared.filter((item) => !chains.has(item.lineKey)).length;
        if (chainsOf(row).length + added > COUNT_MAX_LINES) throw new InventoryCountError('INVENTORY_COUNT_TOO_LARGE', undefined, { maxLines: COUNT_MAX_LINES });
        for (const write of writes) await write();
        await this.backend.repository.advance(tx, ctx.scope, ctx.actorId, row.id, { version: row.version + 1, status: row.status === 'aberta' ? 'contando' : row.status, closing: false });
        const stored = (await this.backend.repository.get(tx, ctx.scope, row.id))!;
        await ctx.audit({
          action: 'inventory.count.record', resource: 'inventory_counts', recordId: row.id,
          summary: recorded.some((line) => line.recountOf !== null) ? 'Contagem do inventário registrada (com recontagem).' : 'Contagem do inventário registrada.',
          before: { status: row.status, version: row.version },
          after: { status: stored.status, version: stored.version, lines: recorded.map((line) => ({ ...line, countedBy: ctx.actorId })) },
        }, this.backend.auditTransaction(tx));
        return { count: toCount(stored), replayed: false };
      });
    } catch (error) {
      throw this.backend.repository.translateError(error);
    }
  }

  async close(ctx: InventoryActorContext, countId: string, access: CountAccess): Promise<{ count: InventoryCount; replayed: boolean }> {
    try {
      return await this.backend.transaction(ctx.scope, async (tx) => {
        const row = await this.visibleCount(tx, ctx.scope, countId, access, true);
        if (row.status === 'em_revisao') return { count: toCount(row), replayed: true };
        if (row.status === 'aberta') throw new InventoryCountError('INVENTORY_COUNT_EMPTY');
        if (row.status !== 'contando') throw new InventoryCountError('INVENTORY_COUNT_STATE', undefined, { status: row.status });
        await this.backend.repository.advance(tx, ctx.scope, ctx.actorId, row.id, { version: row.version + 1, status: 'em_revisao', closing: true });
        const stored = (await this.backend.repository.get(tx, ctx.scope, row.id))!;
        await ctx.audit({
          action: 'inventory.count.close', resource: 'inventory_counts', recordId: row.id, summary: 'Contagem encerrada; o inventário foi para revisão e aprovação.',
          before: { status: row.status, version: row.version }, after: { status: stored.status, version: stored.version },
        }, this.backend.auditTransaction(tx));
        return { count: toCount(stored), replayed: false };
      });
    } catch (error) {
      throw this.backend.repository.translateError(error);
    }
  }

  async cancel(ctx: InventoryActorContext, countId: string, reason: string, access: CountAccess): Promise<{ count: InventoryCount; replayed: boolean }> {
    if (typeof reason !== 'string' || reason.trim() === '' || reason.length > 500) throw invalid('motivo do cancelamento: de 1 a 500 caracteres.');
    try {
      return await this.backend.transaction(ctx.scope, async (tx) => {
        const row = await this.visibleCount(tx, ctx.scope, countId, access, true);
        if (row.status === 'cancelada') return { count: toCount(row), replayed: true };
        if (!ACTIVE.has(row.status)) throw new InventoryCountError('INVENTORY_COUNT_STATE', undefined, { status: row.status });
        await this.backend.repository.markCancelled(tx, ctx.scope, ctx.actorId, row.id, { version: row.version + 1, reason: reason.trim() });
        const stored = (await this.backend.repository.get(tx, ctx.scope, row.id))!;
        await ctx.audit({
          action: 'inventory.count.cancel', resource: 'inventory_counts', recordId: row.id, summary: 'Inventário cancelado; nada foi ajustado no estoque.',
          before: { status: row.status }, after: { status: 'cancelada', reason: reason.trim() },
        }, this.backend.auditTransaction(tx));
        return { count: toCount(stored), replayed: false };
      });
    } catch (error) {
      throw this.backend.repository.translateError(error);
    }
  }

  async review(scope: InventoryScope, countId: string, access: CountAccess): Promise<CountReview> {
    return this.backend.transaction(scope, async (tx) => {
      const row = await this.visibleCount(tx, scope, countId, access, false);
      if (row.status !== 'em_revisao') throw new InventoryCountError('INVENTORY_COUNT_STATE', undefined, { status: row.status });
      return this.buildReview(tx, scope, row);
    });
  }

  async approve(ctx: InventoryActorContext, countId: string, input: CountApproveInput, access: CountAccess): Promise<CountApproved> {
    const key = keyOf(input?.idempotencyKey);
    if (typeof input.previewHash !== 'string' || !HASH.test(input.previewHash)) throw invalid('previewHash: use o valor da prévia.');
    if (typeof input.approverCount !== 'number' || !Number.isSafeInteger(input.approverCount) || input.approverCount < 0) throw invalid('quantidade de aprovadores fora do formato.');
    try {
      return await this.backend.transaction(ctx.scope, async (tx) => {
        // T1: o inventário, antes de qualquer linha de estoque.
        const row = await this.visibleCount(tx, ctx.scope, countId, access, true);
        if (row.status === 'aprovada' && row.approveIdempotencyKey === key) {
          if (row.approvePreviewHash !== input.previewHash) throw new InventoryCountError('INVENTORY_COUNT_IDEMPOTENCY_CONFLICT');
          return this.replayApproval(tx, ctx.scope, row);
        }
        if (row.status !== 'em_revisao') throw new InventoryCountError('INVENTORY_COUNT_STATE', undefined, { status: row.status });
        const review = await this.buildReview(tx, ctx.scope, row);
        if (review.previewHash !== input.previewHash) {
          throw new InventoryLedgerError('INVENTORY_PREVIEW_STALE', 'O inventário mudou depois da prévia (recontagem ou nova linha). Abra a revisão de novo e aprove com os dados atuais.');
        }
        // A cadeia inteira: A conta, B reconta e A aprova também é autoaprovação.
        const counters = countersOf(row);
        const selfApproved = counters.includes(ctx.actorId);
        if (selfApproved && input.approverCount > 1) throw new InventoryCountError('INVENTORY_COUNT_SELF_APPROVAL_FORBIDDEN', undefined, { approverCount: input.approverCount });
        // T2 → T5 e T7 (movimentos) dentro do post; o valor REAL é o do razão.
        const requests = countMovementRequests(row, review.lines);
        const posted = requests.length > 0 ? await this.backend.ledger.post(tx, ctx.scope, ctx.actorId, requests) : [];
        const movements: CountApprovedMovement[] = posted.map((movement) => ({
          id: movement.id, kind: 'count_adjustment', direction: requests[movement.requestIndex]!.direction!, lineId: requests[movement.requestIndex]!.origin.lineId!,
          productId: movement.productId, locationId: movement.locationId, lotId: movement.lotId, qtyMilli: movement.qtyMilli, valueCents: movement.valueCents,
        }));
        const shortageCents = movements.filter((movement) => movement.direction === 'out').reduce((sum, movement) => sum + movement.valueCents, 0);
        const surplusCents = movements.filter((movement) => movement.direction === 'in').reduce((sum, movement) => sum + movement.valueCents, 0);
        await this.backend.repository.markApproved(tx, ctx.scope, ctx.actorId, row.id, {
          version: row.version + 1, idempotencyKey: key, previewHash: input.previewHash, shortageCents, surplusCents, selfApproved,
        });
        const stored = (await this.backend.repository.get(tx, ctx.scope, row.id))!;
        const lines = withRealValues(review.lines, movements);
        await ctx.audit({
          action: 'inventory.count.approve', resource: 'inventory_counts', recordId: row.id,
          summary: selfApproved ? 'Inventário aprovado por quem também contou (único aprovador da empresa); ajustes lançados no estoque.' : 'Inventário aprovado; ajustes lançados no estoque.',
          before: { status: row.status, version: row.version },
          after: {
            status: 'aprovada', version: stored.version, approvedBy: ctx.actorId, countedBy: counters, selfApproved, approverCount: input.approverCount,
            shortageCents, surplusCents, movements: movements.map((movement) => movement.id),
            lines: lines.filter((line) => line.counted).map((line) => ({
              lineId: line.lineId, productId: line.productId, lotId: line.lotId, newLot: line.newLot?.code ?? null, expectedQtyMilli: line.expectedQtyMilli,
              countedQtyMilli: line.countedQtyMilli, differenceMilli: line.differenceMilli, valueCents: line.valueCents,
            })),
          },
        }, this.backend.auditTransaction(tx));
        return { count: toCount(stored), lines, movements, shortageCents, surplusCents, replayed: false };
      });
    } catch (error) {
      throw this.backend.repository.translateError(error);
    }
  }

  /* ---------------------------------------------------------------------------------------------- */

  private replayOpen(earlier: CountRow, fingerprint: string, visible: (locationId: string) => boolean): { count: InventoryCount; replayed: boolean } {
    if (!visible(earlier.locationId) || earlier.requestSha256 !== fingerprint) throw new InventoryCountError('INVENTORY_COUNT_IDEMPOTENCY_CONFLICT');
    return { count: toCount(earlier), replayed: true };
  }

  /** A aprovação repetida (mesma chave e mesmo previewHash): os movimentos gravados na primeira vez, lidos do razão. */
  private async replayApproval(tx: Tx, scope: InventoryScope, row: CountRow): Promise<CountApproved> {
    const review = await this.buildReview(tx, scope, row);
    const requests = countMovementRequests(row, review.lines);
    const stored = new Map((await this.backend.ledgerRepository.findMovementsByEffectKeys(tx, scope, requests.map((request) => request.effectKey)))
      .map((movement) => [movement.effectKey ?? '', movement] as const));
    const movements: CountApprovedMovement[] = requests.flatMap((request) => {
      const movement = stored.get(request.effectKey);
      if (!movement) return [];
      return [{
        id: movement.id, kind: 'count_adjustment' as const, direction: movement.qtyMilli < 0 ? 'out' as const : 'in' as const, lineId: request.origin.lineId!,
        productId: movement.productId, locationId: movement.locationId ?? row.locationId, lotId: movement.lotId, qtyMilli: Math.abs(movement.qtyMilli),
        valueCents: Math.abs(movement.valueCents),
      }];
    });
    return {
      count: toCount(row), lines: withRealValues(review.lines, movements), movements,
      shortageCents: row.approvedShortageCents ?? 0, surplusCents: row.approvedSurplusCents ?? 0, replayed: true,
    };
  }

  /** Diferenças e estimativas, na ordem das linhas. Lido na transação de quem chama (sem trava de estoque). */
  private async buildReview(tx: Tx, scope: InventoryScope, row: CountRow): Promise<CountReview> {
    const chains = chainsOf(row);
    const deltas = await this.backend.repository.movementDeltas(tx, scope, row.locationId, chains.flatMap((chain) => {
      const current = chain.current;
      // Lote novo não existia no instante da contagem: não há movimento dele no intervalo.
      if (current.countedMark === null || chain.base.newLot !== null) return [];
      return [{ key: chain.base.id, productId: chain.base.productId, lotId: chain.base.lotId, fromMark: row.snapshotMark, toMark: current.countedMark }];
    }));
    const lines: CountReviewLine[] = chains.map((chain) => {
      const { base, current } = chain;
      const counted = current.countedQtyMilli !== null;
      const movementsDuringCountMilli = counted ? (deltas.get(base.id) ?? 0) : null;
      const expectedQtyMilli = base.snapshotQtyMilli + (movementsDuringCountMilli ?? 0);
      const differenceMilli = counted ? current.countedQtyMilli! - expectedQtyMilli : null;
      return {
        lineId: current.id, productId: base.productId, lotId: base.lotId, newLot: base.newLot ? { ...base.newLot } : null, counted, snapshotQtyMilli: base.snapshotQtyMilli,
        movementsDuringCountMilli, expectedQtyMilli, countedQtyMilli: current.countedQtyMilli, countedBy: current.countedBy, countedAt: current.countedAt, differenceMilli,
        direction: differenceMilli === null || differenceMilli === 0 ? null : differenceMilli < 0 ? 'out' : 'in', estimatedValueCents: null, costUnknown: false,
      };
    });
    // Estimativa ao custo médio ATUAL, aplicando as linhas na ordem em que o razão vai aplicar (fora do previewHash).
    const positions = new Map<string, { qtyMilli: number; valueCents: number; lastNonZero: { qtyMilli: number; valueCents: number } | null }>();
    for (const line of lines) {
      if (line.direction === null) continue;
      let state = positions.get(line.productId);
      if (!state) {
        const position = await this.backend.ledger.position(tx, scope, line.productId);
        const lastNonZero = position.qtyMilli > 0 ? null : await this.backend.ledgerRepository.lastNonZeroPosition(tx, scope, line.productId);
        state = { qtyMilli: position.qtyMilli, valueCents: position.valueCents, lastNonZero };
        positions.set(line.productId, state);
      }
      const qtyMilli = Math.abs(line.differenceMilli!);
      if (line.direction === 'out') {
        if (qtyMilli > state.qtyMilli) continue; // sem saldo para a falta agora: a aprovação responde 409 com o disponível
        const value = outflowValue(state, qtyMilli);
        if (state.qtyMilli === qtyMilli) state.lastNonZero = { qtyMilli: state.qtyMilli, valueCents: state.valueCents };
        state.qtyMilli -= qtyMilli;
        state.valueCents -= value;
        line.estimatedValueCents = value;
      } else {
        const reference = state.qtyMilli > 0 ? { qtyMilli: state.qtyMilli, valueCents: state.valueCents } : state.lastNonZero;
        const surplus = surplusValue(reference, qtyMilli);
        state.qtyMilli += qtyMilli;
        state.valueCents += surplus.valueCents;
        line.estimatedValueCents = surplus.valueCents;
        line.costUnknown = surplus.costUnknown;
      }
    }
    const count = toCount(row);
    return {
      count, lines, uncountedLines: lines.filter((line) => !line.counted).length,
      estimatedShortageCents: lines.filter((line) => line.direction === 'out').reduce((sum, line) => sum + (line.estimatedValueCents ?? 0), 0),
      estimatedSurplusCents: lines.filter((line) => line.direction === 'in').reduce((sum, line) => sum + (line.estimatedValueCents ?? 0), 0),
      previewHash: countPreviewHash(count, lines),
    };
  }

  private prepareItems(items: CountRecordItem[]): PreparedItem[] {
    if (!Array.isArray(items) || items.length === 0 || items.length > COUNT_MAX_RECORD_ITEMS) throw invalid(`itens: de 1 a ${COUNT_MAX_RECORD_ITEMS} por envio.`);
    const seen = new Set<string>();
    return items.map((item, index) => {
      if (!item || typeof item !== 'object' || !UUID.test(item.productId ?? '')) throw invalid(`item ${index + 1}: produto — use o id (UUID).`);
      const lotId = item.lotId ?? null;
      if (lotId !== null && (typeof lotId !== 'string' || !UUID.test(lotId))) throw invalid(`item ${index + 1}: lote — use o id (UUID) ou deixe sem lote.`);
      if (typeof item.qtyMilli !== 'number' || !Number.isSafeInteger(item.qtyMilli) || item.qtyMilli < 0 || item.qtyMilli > MAX_QTY_MILLI) {
        throw invalid(`item ${index + 1}: quantidade contada em milésimos inteiros, zero ou mais.`);
      }
      const recountOf = item.recountOf ?? null;
      if (recountOf !== null && (typeof recountOf !== 'string' || !UUID.test(recountOf))) throw invalid(`item ${index + 1}: recontagem — use o id (UUID) da contagem vigente.`);
      const productId = item.productId.toLowerCase();
      let newLot: CountNewLot | null = null;
      if (item.newLot !== undefined && item.newLot !== null) {
        if (lotId !== null) throw invalid(`item ${index + 1}: use o lote existente OU um lote novo, nunca os dois.`);
        const normalized = (() => {
          try {
            return normalizeNewLot(productId, { code: item.newLot.code, ...(item.newLot.expiresOn ? { expiresOn: item.newLot.expiresOn } : {}),
              ...(item.newLot.manufacturedOn ? { manufacturedOn: item.newLot.manufacturedOn } : {}) });
          } catch {
            throw invalid(`item ${index + 1}: lote novo — código de até 60 caracteres e datas AAAA-MM-DD.`);
          }
        })();
        newLot = { code: normalized.code, expiresOn: normalized.expiresOn, manufacturedOn: normalized.manufacturedOn };
      }
      const lineKey = countLineKey(productId, lotId?.toLowerCase() ?? null, newLot?.code ?? null);
      if (seen.has(lineKey)) throw invalid(`item ${index + 1}: o mesmo item aparece duas vezes neste envio; envie um número só por item.`);
      seen.add(lineKey);
      return { index, productId, lotId: lotId?.toLowerCase() ?? null, newLot, qtyMilli: item.qtyMilli, recountOf: recountOf?.toLowerCase() ?? null, lineKey };
    });
  }

  /** Produto, recorte do inventário e lote/validade (ADR-0007 §2.7): produto com lote exige lote existente ou novo. */
  private async checkItems(tx: Tx, scope: InventoryScope, row: CountRow, items: PreparedItem[]): Promise<void> {
    const products = await this.stockableProducts(tx, scope, items.map((item) => item.productId));
    const lots: Map<string, LedgerLotRow> = await this.backend.ledgerRepository.loadLots(tx, scope, items.flatMap((item) => (item.lotId ? [item.lotId] : [])));
    const codes = items.flatMap((item) => (item.newLot ? [{ productId: item.productId, code: item.newLot.code }] : []));
    const existing = codes.length > 0 ? await this.backend.ledgerRepository.findLotsByCode(tx, scope, codes) : [];
    for (const item of items) {
      const product = products.get(item.productId)!;
      if (row.productIds && !row.productIds.includes(item.productId)) throw new InventoryCountError('INVENTORY_COUNT_ITEM_OUT_OF_SCOPE', undefined, { productId: item.productId });
      if (!product.tracksLots) {
        if (item.lotId !== null || item.newLot !== null) throw new InventoryLedgerError('INVENTORY_LOT_NOT_TRACKED', undefined, { productId: item.productId });
        continue;
      }
      if (item.lotId === null && item.newLot === null) throw new InventoryLedgerError('INVENTORY_LOT_REQUIRED', undefined, { productId: item.productId });
      if (item.lotId !== null) {
        const lot = lots.get(item.lotId);
        if (!lot || lot.productId !== item.productId) throw new InventoryLedgerError('INVENTORY_LOT_NOT_FOUND', undefined, { lotId: item.lotId });
        continue;
      }
      if (product.tracksExpiry && !item.newLot!.expiresOn) throw new InventoryLedgerError('INVENTORY_LOT_EXPIRY_REQUIRED', undefined, { productId: item.productId });
      if (existing.some((lot) => lot.productId === item.productId && lot.code === item.newLot!.code)) {
        throw new InventoryCountError('INVENTORY_COUNT_LOT_EXISTS', undefined, { productId: item.productId, code: item.newLot!.code });
      }
    }
  }

  private async stockableProducts(tx: Tx, scope: InventoryScope, productIds: readonly string[]): Promise<Map<string, LedgerProductRow>> {
    const products = await this.backend.ledgerRepository.loadProducts(tx, scope, [...new Set(productIds)]);
    for (const productId of productIds) {
      const product = products.get(productId);
      if (!product) throw new InventoryLedgerError('INVENTORY_PRODUCT_NOT_FOUND', undefined, { productId });
      if (product.type !== 'produto') throw new InventoryLedgerError('INVENTORY_PRODUCT_NOT_STOCKABLE', undefined, { productId });
    }
    return products;
  }

  /** O inventário (com ou sem T1), visível pela unidade do depósito; senão 404 igual ao inexistente. */
  private async visibleCount(tx: Tx, scope: InventoryScope, id: string, access: CountAccess, lock: boolean): Promise<CountRow> {
    const row = UUID.test(id) ? (lock ? await this.backend.repository.lock(tx, scope, id.toLowerCase()) : await this.backend.repository.get(tx, scope, id.toLowerCase())) : null;
    const visible = locationsVisibleTo(access);
    if (!row || !visible(row.locationId)) throw new InventoryCountError('INVENTORY_COUNT_NOT_FOUND');
    return row;
  }
}

function withRealValues(lines: readonly CountReviewLine[], movements: readonly CountApprovedMovement[]): CountApprovedLine[] {
  const byLine = new Map<string, number>();
  for (const movement of movements) byLine.set(movement.lineId, (byLine.get(movement.lineId) ?? 0) + movement.valueCents);
  return lines.map((line) => ({ ...line, valueCents: byLine.get(line.lineId) ?? 0 }));
}

/* ------------------------------------------------------------------------------------------------
 * Backends
 * ---------------------------------------------------------------------------------------------- */

export function postgresCountBackend(database: DatabaseService): InventoryCountBackend<LedgerSqlClient> {
  const ledgerRepository = new PostgresStockLedgerRepository();
  return {
    repository: new PostgresCountRepository(),
    ledgerRepository,
    ledger: new StockLedgerService<LedgerSqlClient>(ledgerRepository),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx as DatabaseTransaction,
  };
}

export type InMemoryCountBackend = InventoryCountBackend<unknown> & { memory: InMemoryStockLedgerRepository; counts: InMemoryCountRepository };

/** Razão e inventários em memória numa transação só (desfaz os dois se falhar). */
export function inMemoryCountBackend(memory = new InMemoryStockLedgerRepository(), today = () => '2026-12-13'): InMemoryCountBackend {
  const counts = new InMemoryCountRepository(memory);
  return {
    repository: counts,
    ledgerRepository: memory,
    ledger: new StockLedgerService<unknown>(memory, { today }),
    async transaction(_scope, work) {
      const snapshot = counts.snapshot();
      try {
        return await memory.transaction(work);
      } catch (error) {
        counts.restore(snapshot);
        throw error;
      }
    },
    auditTransaction: () => undefined,
    memory,
    counts,
  };
}
