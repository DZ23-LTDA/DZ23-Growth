/**
 * F5-B3 (ADR-0007 §2.7): serviço dos lotes — lista com saldo por depósito em ordem de validade, correção do lote e os
 * alertas de vencimento que o sino lê. Lote NÃO é criado aqui (só pelo razão, `newLot` → `lot-upsert.ts` da B2).
 *
 * Correção (`update`): numa transação só, trava o lote (`FOR UPDATE`), confere e grava com a trilha
 * `inventory.lot.update` na MESMA transação. Fabricação e fornecedor mudam sempre; a validade só se o lote não tem
 * movimento (`409 INVENTORY_LOT_EXPIRY_LOCKED`) — e o lote nasce junto com a entrada, então na prática nunca. Não mexe em
 * saldo nem custo (nenhuma trava T3–T5).
 *
 * "Hoje" é o dia do relógio (`now`) no fuso da EMPRESA, lido na transação da consulta (FUSO-EMPRESA).
 */
import { businessToday } from '../../../../shared/src/business-date.js';
import { businessTimeZoneOf } from '../../companies/business-time-zone.js';
import { isExpired } from '../ledger/fefo.js';
import { InventoryLotError, daysBetween, expiryAlertTitle, isIsoDate } from './lot.types.js';

import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { LotRepository } from './lot.repository.js';
import type { InventoryLot, InventoryLotBalance, InventoryScope, LotActorContext, LotExpiryAlertView, LotListQuery, LotPatch } from './lot.types.js';

export interface LotServiceDeps<Tx> {
  repository: LotRepository<Tx>;
  /** Transação da empresa (Postgres: `withTenantScope`; memória: a do repositório). */
  transaction<T>(scope: InventoryScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Transação de banco para a trilha gravar junto; `undefined` em memória. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
  /** Dia fixo (AAAA-MM-DD), para teste. Sem ele: o dia de `now` no fuso da empresa. */
  today?: (() => string) | undefined;
  /** Relógio. Padrão: agora. */
  now?: () => Date;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export class LotService<Tx> {
  constructor(private readonly deps: LotServiceDeps<Tx>) {}

  private async todayOf(tx: Tx, scope: InventoryScope): Promise<string> {
    return this.deps.today?.() ?? businessToday(this.deps.now?.() ?? new Date(), await businessTimeZoneOf(this.deps.repository, tx, scope));
  }

  /**
   * Lotes com saldo por depósito, em ordem de validade (sem validade por último; depois código, lote, depósito). Só os
   * depósitos que a pessoa enxerga (`locationIds`, decididos pela rota). Leitura sem trava.
   */
  async list(scope: InventoryScope, query: LotListQuery & { locationIds: readonly string[]; page?: number; pageSize?: number })
    : Promise<{ items: InventoryLotBalance[]; total: number }> {
    if (query.expiringBefore !== undefined && !isIsoDate(query.expiringBefore)) throw new InventoryLotError('INVENTORY_LOT_REQUEST_INVALID');
    const pageSize = query.pageSize ?? 50;
    const page = query.page ?? 1;
    const locationIds = query.locationId === undefined ? query.locationIds : query.locationIds.filter((id) => id.toLowerCase() === query.locationId!.toLowerCase());
    const { today, ...result } = await this.deps.transaction(scope, async (tx) => ({
      today: await this.todayOf(tx, scope),
      ...(await this.deps.repository.listLotBalances(tx, scope, {
        locationIds, ...(query.productId === undefined ? {} : { productId: query.productId }),
        ...(query.expiringBefore === undefined ? {} : { expiringBefore: query.expiringBefore }), limit: pageSize, offset: (page - 1) * pageSize,
      })),
    }));
    return {
      total: result.total,
      items: result.rows.map((row) => ({
        ...row, availableMilli: Math.max(0, row.onHandMilli - row.reservedMilli - row.blockedMilli),
        // A mesma regra do FEFO do razão (B2): vence hoje ainda sai; vencido = validade antes de hoje.
        expired: isExpired(row.expiresOn, today),
      })),
    };
  }

  /** Corrige fabricação e fornecedor (nulo limpa); a validade só antes do 1º movimento. Trilha na mesma transação. */
  async update(ctx: LotActorContext, lotId: string, patch: LotPatch): Promise<InventoryLot> {
    const keys = (['manufacturedOn', 'supplierPartyId', 'expiresOn'] as const).filter((key) => patch[key] !== undefined);
    if (keys.length === 0) throw new InventoryLotError('INVENTORY_LOT_REQUEST_INVALID', 'Nada a corrigir: informe a fabricação, o fornecedor ou a validade do lote.');
    for (const key of ['manufacturedOn', 'expiresOn'] as const) {
      const value = patch[key];
      if (value !== undefined && value !== null && !isIsoDate(value)) throw new InventoryLotError('INVENTORY_LOT_REQUEST_INVALID');
    }
    if (patch.supplierPartyId !== undefined && patch.supplierPartyId !== null && !UUID.test(patch.supplierPartyId)) {
      throw new InventoryLotError('INVENTORY_LOT_REQUEST_INVALID', 'Fornecedor do lote: use o id (UUID) da pessoa.');
    }
    const { repository } = this.deps;
    return this.deps.transaction(ctx.scope, async (tx) => {
      const lot = await repository.findLot(tx, ctx.scope, lotId, true);
      if (!lot) throw new InventoryLotError('INVENTORY_LOT_NOT_FOUND');
      // FIX-F5-O3 (M4): recorte de unidade — o lote precisa ter saldo em algum depósito visível, ou não ter saldo em depósito
      // nenhum; senão a mesma resposta do inexistente (sem trilha).
      if (ctx.visibleLocationIds !== undefined && ctx.visibleLocationIds !== null) {
        const held = await repository.lotStockLocationIds(tx, ctx.scope, lot.id);
        const visible = new Set(ctx.visibleLocationIds.map((id) => id.toLowerCase()));
        if (held.length > 0 && !held.some((id) => visible.has(id))) throw new InventoryLotError('INVENTORY_LOT_NOT_FOUND');
      }
      const next = {
        manufacturedOn: patch.manufacturedOn === undefined ? lot.manufacturedOn : patch.manufacturedOn,
        supplierPartyId: patch.supplierPartyId === undefined ? lot.supplierPartyId : (patch.supplierPartyId === null ? null : patch.supplierPartyId.toLowerCase()),
        expiresOn: patch.expiresOn === undefined ? lot.expiresOn : patch.expiresOn,
      };
      if (next.expiresOn !== lot.expiresOn && (await repository.hasMovements(tx, ctx.scope, lot.id))) {
        throw new InventoryLotError('INVENTORY_LOT_EXPIRY_LOCKED', undefined, { lotId: lot.id, expiresOn: lot.expiresOn });
      }
      if (next.manufacturedOn !== null && next.expiresOn !== null && next.manufacturedOn > next.expiresOn) throw new InventoryLotError('INVENTORY_LOT_DATES_INVALID');
      if (next.expiresOn === null && lot.expiresOn !== null && (await repository.productTracksExpiry(tx, ctx.scope, lot.productId))) {
        throw new InventoryLotError('INVENTORY_LOT_EXPIRY_REQUIRED');
      }
      if (next.supplierPartyId !== null && next.supplierPartyId !== lot.supplierPartyId && !(await repository.supplierExists(tx, ctx.scope, next.supplierPartyId, ctx.reachesParty))) {
        throw new InventoryLotError('INVENTORY_LOT_SUPPLIER_NOT_FOUND');
      }
      const changed = keys.filter((key) => next[key] !== lot[key]);
      if (changed.length === 0) return lot;
      await repository.updateLot(tx, ctx.scope, ctx.actorId, lot.id, next);
      const event: AuditEvent = {
        action: 'inventory.lot.update', resource: 'inventory_lots', recordId: lot.id,
        summary: `Lote ${lot.code} corrigido (${changed.join(', ')}).`,
        before: Object.fromEntries(changed.map((key) => [key, lot[key]])),
        after: Object.fromEntries(changed.map((key) => [key, next[key]])),
      };
      await ctx.audit(event, this.deps.auditTransaction(tx));
      return { ...lot, ...next };
    });
  }

  /**
   * Fonte do sino: o alerta mais urgente de cada lote que ainda tem saldo nos depósitos que a pessoa enxerga, mais urgente
   * primeiro (validade, faixa, mais recente, id). `count` = todos os acionáveis; `alerts` = os primeiros `limit`.
   */
  async expiryAlerts(scope: InventoryScope, query: { locationIds: readonly string[]; limit: number }): Promise<{ count: number; alerts: LotExpiryAlertView[] }> {
    const { today, ...result } = await this.deps.transaction(scope, async (tx) => ({
      today: await this.todayOf(tx, scope), ...(await this.deps.repository.listExpiryAlerts(tx, scope, query)),
    }));
    return {
      count: result.total,
      alerts: result.rows.map((row) => {
        const daysLeft = daysBetween(today, row.expiresOn);
        return {
          id: row.id, lotId: row.lotId, lotCode: row.lotCode, productId: row.productId, productName: row.productName, thresholdDays: row.thresholdDays,
          expiresOn: row.expiresOn, daysLeft, onHandMilli: row.visibleOnHandMilli, createdAt: row.createdAt, title: expiryAlertTitle(row.lotCode, row.productName, daysLeft),
        };
      }),
    };
  }
}
