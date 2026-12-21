/**
 * F5-B4 (ADR-0007 §2.9 (e), §2.10): o serviço da transferência entre depósitos.
 *
 *   create   — fora de transação: forma do pedido (depósitos diferentes, 1–200 linhas sem repetir produto × lote,
 *              quantidade > 0) e a impressão do corpo; dentro: chave repetida (mesmo corpo → a mesma; outro → 409),
 *              depósitos da empresa e ativos, produto e lote, e grava cabeçalho + linhas (rascunho, versão 1).
 *   preview  — o que muda, o disponível na origem AGORA e o valor ESTIMADO ao custo médio atual (fora do previewHash).
 *   complete — T1: a transferência `FOR UPDATE` (estado, versão e previewHash) → UMA chamada ao `post` do razão com
 *              `transfer_out`/`transfer_in` pareados por linha (T2…T5 lá dentro) → estado `concluida` + trilha (T7). Saída e
 *              entrada na MESMA transação: sem saldo, 409 e nada fica gravado (nem a saída). Mesma chave → a mesma.
 *   cancel   — T1; só rascunho; repetir devolve a mesma.
 * Unidade: o chamador passa `visible(locationId)`; depósito (ou transferência com depósito) fora do alcance → 404, a
 * mesma resposta do inexistente. Uma conexão por operação (o razão recebe `tx`; nada abre outra transação dentro).
 */
import { createHash } from 'node:crypto';

import { applyOutflow } from '../../../../shared/src/inventory-math.js';
import { postgresBlindCounts } from '../counts/blind-counts.repository.js';
import { InventoryLedgerError, InMemoryStockLedgerRepository, PostgresStockLedgerRepository, StockLedgerService } from '../ledger/index.js';
import { InMemoryTransferRepository } from './in-memory-transfer.repository.js';
import { PostgresTransferRepository } from './transfer.repository.js';
import { InventoryTransferError, TRANSFER_MAX_LINES } from './transfer.types.js';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { BlindCount } from '../counts/blind-counts.repository.js';
import type { LedgerSqlClient, PostedMovement, StockLedgerRepository, StockMovementRequest } from '../ledger/index.js';
import type { TransferRepository, TransferRow } from './transfer.repository.js';
import type {
  InventoryActorContext, InventoryScope, Transfer, TransferCompleted, TransferCreateInput, TransferPreview, TransferPreviewLine, TransferService,
} from './transfer.types.js';

export interface InventoryTransferBackend<Tx> {
  repository: TransferRepository<Tx>;
  /** Leituras de catálogo, depósito, lote e saldo da empresa (as do razão). */
  ledgerRepository: StockLedgerRepository<Tx>;
  /** A porta do razão (o único que grava movimento e saldo). */
  ledger: StockLedgerService<Tx>;
  /** Uma transação da empresa (RLS do dz23_app). */
  transaction<T>(scope: InventoryScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Transação do banco para a trilha gravar junto; `undefined` em memória. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
  /**
   * FIX-O13B (R2-M-02): contagens CEGAS ativas dos depósitos — com uma, a prévia e o 409 de falta de estoque de quem não aprova
   * inventário vêm sem o disponível. Obrigatória (como a FIX-O12B): a memória declara "nenhuma"; se faltar mesmo assim, a rota
   * esconde de quem não aprova (falha fechada).
   */
  blindCounts(tx: Tx, scope: InventoryScope, locationIds: readonly string[]): Promise<BlindCount[]>;
}

export interface TransferAccess {
  /** O depósito está ao alcance da pessoa (empresa e unidades dela). Padrão: todos. */
  visible?: (locationId: string) => boolean;
}

/**
 * Recorte da CONCLUSÃO da transferência: o de sempre mais a conferência da contagem cega, OBRIGATÓRIA (T-O14-01, TRIAGEM-O14:
 * sem ela a conclusão de quem não aprova inventário passaria por cima da recusa do Ruling R-O14B-01, falha aberta). Quem não
 * precisa conferir (teste, composição interna) passa `async () => undefined` EXPLÍCITO.
 */
export interface TransferCompleteAccess extends TransferAccess {
  /**
   * FIX-O14B (R3-B-03, Ruling R-O14B-01): conferência da conclusão, na MESMA transação, depois da trava do documento e ANTES
   * de gravar — lança para recusar (a rota recusa a quem não aprova inventário o produto em contagem cega na origem ou no
   * destino). Recebe os produtos de cada depósito tocado.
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
const ORIGIN_KIND = 'transferencia';

const invalid = (message: string) => new InventoryTransferError('INVENTORY_TRANSFER_INVALID', message);

type NormalizedCreate = {
  fromLocationId: string;
  toLocationId: string;
  reason: string | null;
  items: Array<{ lineNo: number; productId: string; lotId: string | null; qtyMilli: number }>;
};

function keyOf(value: unknown, label = 'chave de envio (idempotencyKey)'): string {
  if (typeof value !== 'string' || value.trim().length < 16 || value.trim().length > 128) throw invalid(`${label}: de 16 a 128 caracteres.`);
  return value.trim();
}

function normalizeCreate(input: TransferCreateInput): NormalizedCreate {
  if (!input || typeof input !== 'object') throw invalid('envie os depósitos e as linhas da transferência.');
  if (!UUID.test(input.fromLocationId ?? '') || !UUID.test(input.toLocationId ?? '')) throw invalid('depósitos: use os ids (UUID) de origem e destino.');
  const fromLocationId = input.fromLocationId.toLowerCase();
  const toLocationId = input.toLocationId.toLowerCase();
  if (fromLocationId === toLocationId) throw new InventoryTransferError('INVENTORY_TRANSFER_SAME_LOCATION');
  if (input.reason !== undefined && input.reason !== null && (typeof input.reason !== 'string' || input.reason.length > 500)) throw invalid('motivo: até 500 caracteres.');
  if (!Array.isArray(input.items) || input.items.length === 0 || input.items.length > TRANSFER_MAX_LINES) throw invalid(`linhas: de 1 a ${TRANSFER_MAX_LINES}.`);
  const seen = new Set<string>();
  const items = input.items.map((item, index) => {
    if (!item || !UUID.test(item.productId ?? '') || (item.lotId !== null && (typeof item.lotId !== 'string' || !UUID.test(item.lotId)))) {
      throw invalid(`linha ${index + 1}: produto e lote — use os ids (UUID); lote pode ser null.`);
    }
    if (typeof item.qtyMilli !== 'number' || !Number.isSafeInteger(item.qtyMilli) || item.qtyMilli <= 0 || item.qtyMilli > 999_999_999_999_999) {
      throw invalid(`linha ${index + 1}: quantidade em milésimos inteiros maior que zero.`);
    }
    const productId = item.productId.toLowerCase();
    const lotId = item.lotId?.toLowerCase() ?? null;
    const key = `${productId}|${lotId ?? ''}`;
    if (seen.has(key)) throw invalid(`linha ${index + 1}: o mesmo produto e lote aparece duas vezes; some as quantidades numa linha.`);
    seen.add(key);
    return { lineNo: index + 1, productId, lotId, qtyMilli: item.qtyMilli };
  });
  const reason = typeof input.reason === 'string' && input.reason.trim() !== '' ? input.reason.trim() : null;
  return { fromLocationId, toLocationId, reason, items };
}

/** Impressão do corpo (o motivo é texto de exibição e fica fora). */
function createFingerprint(input: NormalizedCreate): string {
  return createHash('sha256').update(JSON.stringify(['inventory-transfer-create:v1', input.fromLocationId, input.toLocationId,
    input.items.map((item) => [item.lineNo, item.productId, item.lotId, item.qtyMilli])])).digest('hex');
}

/**
 * previewHash (ADR-0007 §2.10): só o que a pessoa decide — documento e versão, estado, depósitos, linhas (produto, lote,
 * quantidade). O valor (estimado ao custo médio) fica FORA: uma venda no meio não invalida a prévia.
 */
export function transferPreviewHash(transfer: Pick<Transfer, 'id' | 'version' | 'status' | 'fromLocationId' | 'toLocationId' | 'items'>): string {
  const items = [...transfer.items].sort((left, right) => left.lineNo - right.lineNo).map((item) => [item.id, item.lineNo, item.productId, item.lotId, item.qtyMilli]);
  return createHash('sha256').update(JSON.stringify(['inventory-transfer:v1', transfer.id, transfer.version, transfer.status, transfer.fromLocationId,
    transfer.toLocationId, items])).digest('hex');
}

/** A transferência como a API devolve (sem a chave e a impressão do pedido). */
export function toTransfer(row: TransferRow): Transfer {
  const { idempotencyKey: _key, requestSha256: _sha, completeIdempotencyKey: _complete, ...transfer } = row;
  return transfer;
}

/** Os pedidos ao razão: por linha, `transfer_out` e logo depois o `transfer_in` pareado (mesma origem e linha). */
export function transferMovementRequests(transfer: Pick<Transfer, 'id' | 'fromLocationId' | 'toLocationId' | 'items' | 'reason'>): StockMovementRequest[] {
  const reason = transfer.reason ? `Transferência: ${transfer.reason}` : 'Transferência entre depósitos';
  return [...transfer.items].sort((left, right) => left.lineNo - right.lineNo).flatMap((item) => {
    const origin = { kind: ORIGIN_KIND, id: transfer.id, lineId: item.id };
    return [
      { kind: 'transfer_out', productId: item.productId, locationId: transfer.fromLocationId, lotId: item.lotId, qtyMilli: item.qtyMilli, origin,
        effectKey: `transfer:${transfer.id}:${item.id}:out`, reason },
      { kind: 'transfer_in', productId: item.productId, locationId: transfer.toLocationId, lotId: item.lotId, qtyMilli: item.qtyMilli, origin,
        effectKey: `transfer:${transfer.id}:${item.id}:in`, reason },
    ] satisfies StockMovementRequest[];
  });
}

export class InventoryTransferService<Tx> implements TransferService {
  constructor(private readonly backend: InventoryTransferBackend<Tx>) {}

  async create(ctx: InventoryActorContext, input: TransferCreateInput, idempotencyKey: string, access: TransferAccess = {}): Promise<{ transfer: Transfer; replayed: boolean }> {
    const key = keyOf(idempotencyKey);
    const normalized = normalizeCreate(input);
    const fingerprint = createFingerprint(normalized);
    const visible = access.visible ?? (() => true);
    // Depósito fora do alcance da pessoa: a mesma resposta do inexistente (não revela que existe).
    if (!visible(normalized.fromLocationId) || !visible(normalized.toLocationId)) throw new InventoryLedgerError('INVENTORY_LOCATION_NOT_FOUND');
    try {
      return await this.backend.transaction(ctx.scope, async (tx) => {
        const earlier = await this.backend.repository.findByIdempotencyKey(tx, ctx.scope, key);
        if (earlier) return this.replayCreate(earlier, fingerprint, visible);
        await this.checkCreate(tx, ctx.scope, normalized);
        const id = await this.backend.repository.insert(tx, ctx.scope, ctx.actorId, { ...normalized, idempotencyKey: key, requestSha256: fingerprint });
        const stored = (await this.backend.repository.get(tx, ctx.scope, id))!;
        await ctx.audit({
          action: 'inventory.transfer.create', resource: 'inventory_transfers', recordId: id,
          summary: `Transferência em rascunho com ${normalized.items.length} linha(s) entre depósitos.`,
          after: { fromLocationId: normalized.fromLocationId, toLocationId: normalized.toLocationId, items: stored.items.map((item) => ({ productId: item.productId, lotId: item.lotId, qtyMilli: item.qtyMilli })) },
        }, this.backend.auditTransaction(tx));
        return { transfer: toTransfer(stored), replayed: false };
      });
    } catch (error) {
      const translated = this.backend.repository.translateError(error);
      // Corrida da mesma chave (índice único): a outra transação gravou; relê e devolve a mesma (ou 409 se outro corpo).
      if (translated instanceof InventoryLedgerError && translated.code === 'INVENTORY_CONCURRENT_UPDATE') {
        const earlier = await this.backend.transaction(ctx.scope, (tx) => this.backend.repository.findByIdempotencyKey(tx, ctx.scope, key));
        if (earlier) return this.replayCreate(earlier, fingerprint, visible);
      }
      throw translated;
    }
  }

  async get(scope: InventoryScope, id: string, access: TransferAccess = {}): Promise<Transfer> {
    return this.backend.transaction(scope, async (tx) => toTransfer(await this.visibleTransfer(tx, scope, id, access, false)));
  }

  async list(scope: InventoryScope, filter: { locationIds: readonly string[]; status?: Transfer['status']; limit: number; offset: number }): Promise<{ items: Transfer[]; total: number }> {
    const result = await this.backend.transaction(scope, (tx) => this.backend.repository.list(tx, scope, filter));
    return { items: result.rows.map(toTransfer), total: result.total };
  }

  async preview(scope: InventoryScope, id: string, access: TransferAccess = {}): Promise<TransferPreview> {
    return this.backend.transaction(scope, async (tx) => {
      const row = await this.visibleTransfer(tx, scope, id, access, false);
      if (row.status !== 'rascunho') throw new InventoryTransferError('INVENTORY_TRANSFER_STATE', undefined, { status: row.status });
      const available = await this.backend.ledger.available(tx, scope, row.items.map((item) => ({ productId: item.productId, locationId: row.fromLocationId, lotId: item.lotId })));
      const positions = new Map<string, { qtyMilli: number; valueCents: number }>();
      for (const productId of new Set(row.items.map((item) => item.productId))) positions.set(productId, await this.backend.ledger.position(tx, scope, productId));
      const lines: TransferPreviewLine[] = row.items.map((item) => {
        const availableQtyMilli = available.get(`${item.productId}|${row.fromLocationId}|${item.lotId ?? ''}`) ?? 0;
        const position = positions.get(item.productId)!;
        // Saída e entrada pareadas na mesma chamada: cada linha sai da posição de antes dela (a entrada devolve o valor).
        const estimatedValueCents = item.qtyMilli <= position.qtyMilli ? applyOutflow(position, item.qtyMilli).valueCents : null;
        return { itemId: item.id, lineNo: item.lineNo, productId: item.productId, lotId: item.lotId, qtyMilli: item.qtyMilli, availableQtyMilli,
          sufficient: availableQtyMilli >= item.qtyMilli, estimatedValueCents };
      });
      return {
        transfer: toTransfer(row), lines, estimatedValueCents: lines.reduce((sum, line) => sum + (line.estimatedValueCents ?? 0), 0), previewHash: transferPreviewHash(row),
      };
    });
  }

  async complete(ctx: InventoryActorContext, id: string, input: { previewHash: string; idempotencyKey: string }, access: TransferCompleteAccess): Promise<TransferCompleted> {
    requireBeforePost(access);
    const key = keyOf(input?.idempotencyKey);
    if (typeof input.previewHash !== 'string' || !HASH.test(input.previewHash)) throw invalid('previewHash: use o valor da prévia.');
    try {
      return await this.backend.transaction(ctx.scope, async (tx) => {
        // T1: o documento de origem, antes de qualquer linha de estoque.
        const row = await this.visibleTransfer(tx, ctx.scope, id, access, true);
        if (row.status === 'concluida' && row.completeIdempotencyKey === key) {
          // FIX-F5-O3 (B5): a repetição só vale com o MESMO corpo. A conclusão sai do rascunho na versão anterior (as linhas não
          // mudam depois): o previewHash daquele momento se recalcula; outro previewHash com a mesma chave → 409.
          if (transferPreviewHash({ ...row, version: row.version - 1, status: 'rascunho' }) !== input.previewHash) {
            throw new InventoryTransferError('INVENTORY_TRANSFER_IDEMPOTENCY_CONFLICT');
          }
          return { transfer: toTransfer(row), movements: [], replayed: true };
        }
        if (row.status !== 'rascunho') throw new InventoryTransferError('INVENTORY_TRANSFER_STATE', undefined, { status: row.status });
        if (transferPreviewHash(row) !== input.previewHash) throw new InventoryLedgerError('INVENTORY_PREVIEW_STALE', 'A transferência mudou depois da prévia. Abra a prévia de novo e confirme com os dados atuais.');
        const productIds = row.items.map((item) => item.productId);
        await access.beforePost(tx, [{ locationId: row.fromLocationId, productIds }, { locationId: row.toLocationId, productIds }]);
        // T2 → T5 e T7 (movimentos) dentro do post; saída e entrada na mesma chamada.
        const posted = await this.backend.ledger.post(tx, ctx.scope, ctx.actorId, transferMovementRequests(row));
        const value = sumValue(posted, 'transfer_out');
        if (value !== sumValue(posted, 'transfer_in')) {
          throw new InventoryLedgerError('INVENTORY_LEDGER_INCONSISTENT', 'A entrada da transferência não recebeu o valor da saída. Nada foi gravado; acione o suporte.');
        }
        await this.backend.repository.markCompleted(tx, ctx.scope, ctx.actorId, row.id, { version: row.version + 1, idempotencyKey: key, valueCents: value });
        const stored = (await this.backend.repository.get(tx, ctx.scope, row.id))!;
        await ctx.audit({
          action: 'inventory.transfer.complete', resource: 'inventory_transfers', recordId: row.id,
          summary: `Transferência concluída: ${row.items.length} linha(s) saíram da origem e entraram no destino pelo mesmo valor.`,
          before: { status: 'rascunho', version: row.version },
          after: { status: 'concluida', version: stored.version, valueCents: value, movements: posted.map((movement) => movement.id) },
        }, this.backend.auditTransaction(tx));
        return {
          transfer: toTransfer(stored),
          movements: posted.map((movement) => ({
            id: movement.id, kind: movement.kind as 'transfer_out' | 'transfer_in', itemId: row.items[Math.floor(movement.requestIndex / 2)]!.id, productId: movement.productId,
            locationId: movement.locationId, lotId: movement.lotId, qtyMilli: movement.qtyMilli, valueCents: movement.valueCents,
          })),
          replayed: false,
        };
      });
    } catch (error) {
      throw this.backend.repository.translateError(error);
    }
  }

  async cancel(ctx: InventoryActorContext, id: string, reason: string, access: TransferAccess = {}): Promise<{ transfer: Transfer; replayed: boolean }> {
    if (typeof reason !== 'string' || reason.trim() === '' || reason.length > 500) throw invalid('motivo do cancelamento: de 1 a 500 caracteres.');
    try {
      return await this.backend.transaction(ctx.scope, async (tx) => {
        const row = await this.visibleTransfer(tx, ctx.scope, id, access, true);
        if (row.status === 'cancelada') return { transfer: toTransfer(row), replayed: true };
        if (row.status !== 'rascunho') throw new InventoryTransferError('INVENTORY_TRANSFER_STATE', undefined, { status: row.status });
        await this.backend.repository.markCancelled(tx, ctx.scope, ctx.actorId, row.id, { version: row.version + 1, reason: reason.trim() });
        const stored = (await this.backend.repository.get(tx, ctx.scope, row.id))!;
        await ctx.audit({
          action: 'inventory.transfer.cancel', resource: 'inventory_transfers', recordId: row.id, summary: 'Transferência em rascunho cancelada; nada saiu do estoque.',
          before: { status: 'rascunho' }, after: { status: 'cancelada', reason: reason.trim() },
        }, this.backend.auditTransaction(tx));
        return { transfer: toTransfer(stored), replayed: false };
      });
    } catch (error) {
      throw this.backend.repository.translateError(error);
    }
  }

  private replayCreate(earlier: TransferRow, fingerprint: string, visible: (locationId: string) => boolean): { transfer: Transfer; replayed: boolean } {
    if (!visible(earlier.fromLocationId) || !visible(earlier.toLocationId) || earlier.requestSha256 !== fingerprint) {
      throw new InventoryTransferError('INVENTORY_TRANSFER_IDEMPOTENCY_CONFLICT');
    }
    return { transfer: toTransfer(earlier), replayed: true };
  }

  /** Depósitos da empresa e ativos; produtos com estoque próprio e linha de saldo na empresa; lote do produto. */
  private async checkCreate(tx: Tx, scope: InventoryScope, input: NormalizedCreate): Promise<void> {
    const locations = await this.backend.ledgerRepository.loadLocations(tx, scope, [input.fromLocationId, input.toLocationId]);
    for (const id of [input.fromLocationId, input.toLocationId]) {
      const location = locations.get(id);
      if (!location) throw new InventoryLedgerError('INVENTORY_LOCATION_NOT_FOUND', undefined, { locationId: id });
      if (!location.active) {
        throw new InventoryLedgerError('INVENTORY_LOCATION_INACTIVE', `O depósito ${location.code} está desativado e não movimenta estoque. Ative o depósito ou escolha outro.`, { locationId: id });
      }
    }
    const products = await this.backend.ledgerRepository.loadProducts(tx, scope, input.items.map((item) => item.productId));
    const lots = await this.backend.ledgerRepository.loadLots(tx, scope, input.items.flatMap((item) => (item.lotId ? [item.lotId] : [])));
    for (const item of input.items) {
      const product = products.get(item.productId);
      if (!product) throw new InventoryLedgerError('INVENTORY_PRODUCT_NOT_FOUND', undefined, { productId: item.productId, lineNo: item.lineNo });
      if (product.type !== 'produto') throw new InventoryLedgerError('INVENTORY_PRODUCT_NOT_STOCKABLE', undefined, { productId: item.productId, lineNo: item.lineNo });
      if (item.lotId) {
        const lot = lots.get(item.lotId);
        if (!lot || lot.productId !== item.productId) throw new InventoryLedgerError('INVENTORY_LOT_NOT_FOUND', undefined, { lotId: item.lotId, lineNo: item.lineNo });
        if (!product.tracksLots) throw new InventoryLedgerError('INVENTORY_LOT_NOT_TRACKED', undefined, { productId: item.productId, lineNo: item.lineNo });
      }
      // A linha precisa da posição da empresa (FK): produto que nunca teve estoque não tem o que transferir.
      if (!(await this.backend.ledgerRepository.readCompanyStock(tx, scope, item.productId))) {
        throw new InventoryLedgerError('INVENTORY_INSUFFICIENT_STOCK', `Estoque insuficiente de ${product.name}: a empresa ainda não tem saldo deste produto. Lance uma entrada antes de transferir.`,
          { productId: item.productId, locationId: input.fromLocationId, lotId: item.lotId, availableQtyMilli: 0, requestedQtyMilli: item.qtyMilli });
      }
    }
  }

  /** A transferência (com ou sem T1), visível pela unidade dos dois depósitos; senão 404 igual ao inexistente. */
  private async visibleTransfer(tx: Tx, scope: InventoryScope, id: string, access: TransferAccess, lock: boolean): Promise<TransferRow> {
    const row = UUID.test(id) ? (lock ? await this.backend.repository.lock(tx, scope, id.toLowerCase()) : await this.backend.repository.get(tx, scope, id.toLowerCase())) : null;
    const visible = access.visible ?? (() => true);
    if (!row || !visible(row.fromLocationId) || !visible(row.toLocationId)) throw new InventoryTransferError('INVENTORY_TRANSFER_NOT_FOUND');
    return row;
  }
}

function sumValue(movements: readonly PostedMovement[], kind: 'transfer_out' | 'transfer_in'): number {
  return movements.filter((movement) => movement.kind === kind).reduce((sum, movement) => sum + movement.valueCents, 0);
}

/* ------------------------------------------------------------------------------------------------
 * Backends
 * ---------------------------------------------------------------------------------------------- */

export function postgresTransferBackend(database: DatabaseService): InventoryTransferBackend<LedgerSqlClient> {
  const ledgerRepository = new PostgresStockLedgerRepository();
  return {
    repository: new PostgresTransferRepository(),
    ledgerRepository,
    ledger: new StockLedgerService<LedgerSqlClient>(ledgerRepository),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx as DatabaseTransaction,
    blindCounts: postgresBlindCounts,
  };
}

export type InMemoryTransferBackend = InventoryTransferBackend<unknown> & { memory: InMemoryStockLedgerRepository; transfers: InMemoryTransferRepository };

/** Razão e transferências em memória numa transação só (desfaz os dois se falhar). */
export function inMemoryTransferBackend(memory = new InMemoryStockLedgerRepository(), today = () => '2026-12-13'): InMemoryTransferBackend {
  const transfers = new InMemoryTransferRepository();
  return {
    repository: transfers,
    ledgerRepository: memory,
    ledger: new StockLedgerService<unknown>(memory, { today }),
    async transaction(_scope, work) {
      const snapshot = transfers.snapshot();
      try {
        return await memory.transaction(work);
      } catch (error) {
        transfers.restore(snapshot);
        throw error;
      }
    },
    auditTransaction: () => undefined,
    // Em memória não há contagem cega (o teste que precisa dela injeta a sua): declarado, não omitido (FIX-O13B).
    blindCounts: async () => [],
    memory,
    transfers,
  };
}
