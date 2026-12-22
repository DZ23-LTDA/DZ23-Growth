/**
 * F5-B4 (ADR-0007 §2.8): bloqueio de estoque por depósito × lote. Só-inserção: bloquear grava uma linha; liberar grava
 * OUTRA linha (`releases_block_id`, uma vez só — UNIQUE do banco) e devolve a quantidade ao disponível. Lote vencido pode
 * ser bloqueado (é o uso comum). Saída nunca consome bloqueado (o razão confere `em mãos − reservado − bloqueado`).
 *
 * Travas: depósito `FOR SHARE` (criar) → T5 linha do depósito × lote. A linha do bloqueio não se trava (o app não tem
 * UPDATE em `inventory_blocks`); quem serializa é a linha T5 — a reconferência da chave e da liberação vem DEPOIS dela.
 * Idempotência: `idempotency_key` + impressão do corpo (produto, depósito, lote, quantidade; o motivo é texto de
 * exibição e fica fora) → mesma chave e corpo devolve o gravado; outro corpo → 409 INVENTORY_IDEMPOTENCY_CONFLICT.
 */
import { createHash } from 'node:crypto';

import { InventoryLedgerError, saoPauloToday } from '../ledger/index.js';
import { balanceKeyOf, insufficientHold, positiveQtyMilli, resolveHoldTargets, UUID_PATTERN } from './hold-target.js';
import { InventoryHoldError } from './reservation.types.js';

import type { BlockRow, InventoryHoldRepository } from './reservation.repository.js';
import type { BlockInput, HoldOptions, InventoryBlock, InventoryScope } from './reservation.types.js';

export interface BlockServiceDeps {
  now?: () => Date;
}

export interface BlockResult {
  block: InventoryBlock;
  replayed: boolean;
}

const invalid = (message: string) => new InventoryHoldError('INVENTORY_BLOCK_INVALID', message);

function blockFingerprint(input: { productId: string; locationId: string; lotId: string | null; qtyMilli: number }): string {
  return createHash('sha256').update(JSON.stringify(['inventory-block:v1', input.productId, input.locationId, input.lotId, input.qtyMilli])).digest('hex');
}

function releaseFingerprint(blockId: string): string {
  return createHash('sha256').update(JSON.stringify(['inventory-block-release:v1', blockId])).digest('hex');
}

function idempotencyKeyOf(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length < 16 || value.trim().length > 128) throw invalid('chave de envio (idempotencyKey): de 16 a 128 caracteres.');
  return value.trim();
}

function reasonOf(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > 500) throw invalid('motivo: escreva de 1 a 500 caracteres.');
  return value.trim();
}

/** Bloqueio gravado + a liberação dele (ou null). */
export function toInventoryBlock(row: BlockRow, release: BlockRow | null): InventoryBlock {
  return {
    id: row.id, productId: row.productId, locationId: row.locationId, lotId: row.lotId, qtyMilli: row.qtyMilli, reason: row.reason, createdAt: row.createdAt,
    createdBy: row.createdBy,
    release: release ? { id: release.id, reason: release.reason, releasedAt: release.releasedAt ?? release.createdAt, releasedBy: release.createdBy } : null,
  };
}

export class InventoryBlockService<Tx> {
  private readonly now: () => Date;

  constructor(private readonly repository: InventoryHoldRepository<Tx>, deps: BlockServiceDeps = {}) {
    this.now = deps.now ?? (() => new Date());
  }

  /** Bloqueia `qtyMilli` do depósito × lote. `visible` decide a unidade do depósito (404 igual ao inexistente). */
  async block(tx: Tx, scope: InventoryScope, actorId: string, input: BlockInput, idempotencyKey: string, visible: (locationId: string) => boolean,
    options: HoldOptions<Tx> = {}): Promise<BlockResult> {
    try {
      return await this.blockInside(tx, scope, actorId, input, idempotencyKey, visible, options);
    } catch (error) {
      throw this.repository.translateError(error);
    }
  }

  /** Libera o bloqueio (linha nova). Mesma chave → a mesma liberação; outra chave com o bloqueio já liberado → 409. */
  async release(tx: Tx, scope: InventoryScope, actorId: string, blockId: string, input: { reason: string; idempotencyKey: string },
    visible: (locationId: string) => boolean, options: HoldOptions<Tx> = {}): Promise<BlockResult> {
    try {
      return await this.releaseInside(tx, scope, actorId, blockId, input, visible, options);
    } catch (error) {
      throw this.repository.translateError(error);
    }
  }

  private async blockInside(tx: Tx, scope: InventoryScope, actorId: string, input: BlockInput, rawKey: string, visible: (locationId: string) => boolean,
    options: HoldOptions<Tx>): Promise<BlockResult> {
    const key = idempotencyKeyOf(rawKey);
    if (!input || !UUID_PATTERN.test(input.productId ?? '') || !UUID_PATTERN.test(input.locationId ?? '')
      || (input.lotId !== null && (typeof input.lotId !== 'string' || !UUID_PATTERN.test(input.lotId)))) {
      throw invalid('produto, depósito e lote: use os ids (UUID); lote pode ser null em produto sem lote.');
    }
    const target = { productId: input.productId.toLowerCase(), locationId: input.locationId.toLowerCase(), lotId: input.lotId?.toLowerCase() ?? null };
    const qtyMilli = positiveQtyMilli(input.qtyMilli);
    const reason = reasonOf(input.reason);
    if (!visible(target.locationId)) throw new InventoryLedgerError('INVENTORY_LOCATION_NOT_FOUND');
    const fingerprint = blockFingerprint({ ...target, qtyMilli });
    const replay = async (row: BlockRow): Promise<BlockResult> => {
      if (row.releasesBlockId !== null || row.requestSha256 !== fingerprint) throw new InventoryLedgerError('INVENTORY_IDEMPOTENCY_CONFLICT', undefined, { idempotencyKey: key });
      return { block: toInventoryBlock(row, await this.repository.findRelease(tx, scope, row.id)), replayed: true };
    };
    const earlier = await this.repository.findBlockByKey(tx, scope, key);
    if (earlier) return replay(earlier);
    const [resolved] = await resolveHoldTargets(this.repository, tx, scope, [target], { today: saoPauloToday(this.now), refuseExpired: false });
    // Depósito FOR SHARE (inativo não bloqueia) → T5.
    const location = (await this.repository.lockLocations(tx, scope, [target.locationId])).get(target.locationId);
    if (!location) throw new InventoryLedgerError('INVENTORY_LOCATION_NOT_FOUND');
    if (!location.active) throw new InventoryLedgerError('INVENTORY_LOCATION_INACTIVE', `O depósito ${location.code} está desativado e não bloqueia estoque. Ative o depósito ou escolha outro.`);
    // T3 compartilhada antes de T5 (a FK do bloqueio para a empresa toma esta trava na inserção).
    await this.repository.shareCompanyStock(tx, scope, [target.productId]);
    const balance =(await this.repository.lockBalances(tx, scope, actorId, [target])).find((row) => balanceKeyOf(row) === balanceKeyOf(target));
    const late = await this.repository.findBlockByKey(tx, scope, key);
    if (late) return replay(late);
    const available = balance ? balance.onHandMilli - balance.reservedMilli - balance.blockedMilli : 0;
    if (!balance || available < qtyMilli) throw insufficientHold('bloquear', resolved!, Math.max(0, available), qtyMilli);
    const id = await this.repository.insertBlock(tx, scope, actorId, {
      ...target, qtyMilli, reason, releasesBlockId: null, releasedAt: null, idempotencyKey: key, requestSha256: fingerprint,
    });
    balance.blockedMilli += qtyMilli;
    await this.repository.setBalanceHolds(tx, scope, actorId, balance.id, balance.reservedMilli, balance.blockedMilli);
    if (options.audit) {
      await options.audit({
        action: 'inventory.block.create', resource: 'inventory_blocks', recordId: id,
        summary: `Bloqueio de ${resolved!.product.name} no depósito ${location.code}: a quantidade sai do disponível.`,
        after: { ...target, qtyMilli, reason, blockedAfterMilli: balance.blockedMilli },
      }, tx);
    }
    const stored = await this.repository.findBlock(tx, scope, id);
    return { block: toInventoryBlock(stored!, null), replayed: false };
  }

  private async releaseInside(tx: Tx, scope: InventoryScope, actorId: string, blockId: string, input: { reason: string; idempotencyKey: string },
    visible: (locationId: string) => boolean, options: HoldOptions<Tx>): Promise<BlockResult> {
    const key = idempotencyKeyOf(input?.idempotencyKey);
    const reason = reasonOf(input?.reason);
    const block = UUID_PATTERN.test(blockId) ? await this.repository.findBlock(tx, scope, blockId.toLowerCase()) : null;
    if (!block || block.releasesBlockId !== null || !visible(block.locationId)) throw new InventoryHoldError('INVENTORY_BLOCK_NOT_FOUND');
    const fingerprint = releaseFingerprint(block.id);
    const answer = (release: BlockRow): BlockResult => {
      if (release.idempotencyKey !== key) throw new InventoryHoldError('INVENTORY_BLOCK_ALREADY_RELEASED', undefined, { blockId: block.id });
      return { block: toInventoryBlock(block, release), replayed: true };
    };
    const earlier = await this.repository.findRelease(tx, scope, block.id);
    if (earlier) return answer(earlier);
    const keyRow = await this.repository.findBlockByKey(tx, scope, key);
    if (keyRow) throw new InventoryLedgerError('INVENTORY_IDEMPOTENCY_CONFLICT', undefined, { idempotencyKey: key });
    // T3 compartilhada (a FK da linha de liberação) → T5 (a linha do bloqueio não se trava: só-inserção) → reconfere a
    // liberação e a chave depois da trava.
    await this.repository.shareCompanyStock(tx, scope, [block.productId]);
    const balance =(await this.repository.lockBalances(tx, scope, actorId, [block])).find((row) => balanceKeyOf(row) === balanceKeyOf(block));
    const late = await this.repository.findRelease(tx, scope, block.id);
    if (late) return answer(late);
    if (await this.repository.findBlockByKey(tx, scope, key)) throw new InventoryLedgerError('INVENTORY_IDEMPOTENCY_CONFLICT', undefined, { idempotencyKey: key });
    if (!balance || balance.blockedMilli < block.qtyMilli) {
      throw new InventoryLedgerError('INVENTORY_LEDGER_INCONSISTENT', 'O bloqueado do depósito é menor que o bloqueio. Nada foi liberado; rode a conferência do estoque.', { blockId: block.id });
    }
    const id = await this.repository.insertBlock(tx, scope, actorId, {
      locationId: block.locationId, productId: block.productId, lotId: block.lotId, qtyMilli: block.qtyMilli, reason, releasesBlockId: block.id,
      releasedAt: this.now().toISOString(), idempotencyKey: key, requestSha256: fingerprint,
    });
    balance.blockedMilli -= block.qtyMilli;
    await this.repository.setBalanceHolds(tx, scope, actorId, balance.id, balance.reservedMilli, balance.blockedMilli);
    if (options.audit) {
      await options.audit({
        action: 'inventory.block.release', resource: 'inventory_blocks', recordId: block.id,
        summary: 'Bloqueio liberado: a quantidade voltou ao disponível.',
        before: { released: false },
        after: { released: true, releaseId: id, productId: block.productId, locationId: block.locationId, lotId: block.lotId, qtyMilli: block.qtyMilli, reason, blockedAfterMilli: balance.blockedMilli },
      }, tx);
    }
    const release = await this.repository.findRelease(tx, scope, block.id);
    return { block: toInventoryBlock(block, release), replayed: false };
  }
}
