import { randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

import { toCents } from '../../../shared/src/money.js';
import { AccessDeniedError, accessDeniedMessage } from '../access-control/require-access.js';
import { PosError } from './pos.errors.js';
import { ShiftError, ShiftService, postgresShiftBackend } from './shifts/index.js';
import { assertPosSaleWithoutLiveFiscalDocument } from './pos-fiscal-lock.js';
import { buildPosOutboxDiagnostic, buildPosOutboxEffectKey } from './pos.integration-outbox.js';
import { DrizzlePosCatalogPort, resolvePosSaleItems } from './pos-catalog.port.js';
import { InventoryStockService } from '../inventory/index.js';
import { PosFinanceLedgerService } from '../finance/index.js';
import {
  posCashMovements,
  posCashRegisters,
  posFinalizeIdempotency,
  posSaleIntegrationOutbox,
  posSaleItems,
  posSalePayments,
  posSales,
} from './pos.schema.js';

import type { DatabaseService } from '../database/index.js';
import type { DatabaseClient, DatabaseTransaction } from '../database/connection/client.js';
import type {
  PosCancelSaleInput,
  PosCashMovement,
  PosCashMovementType,
  PosCashRegister,
  PosFinalizeSaleInput,
  PosInternalCashMovementType,
  PosPaymentMethod,
  PosSale,
  PosSaleItem,
  PosSalePayment,
  PosScope,
} from './pos.types.js';
import type {
  PosCashMovementRow,
  PosCashRegisterRow,
  PosSaleIntegrationOutboxRow,
  PosSaleItemRow,
  PosSalePaymentRow,
  PosSaleRow,
} from './pos.schema.js';
import type { PosOutboxDiagnostic } from './pos.integration-outbox.js';
import type { PosCatalogPort } from './pos-catalog.port.js';
import type { PosActorContext, Shift, ShiftBackend } from './shifts/index.js';
import { posSalesSyncTaskId } from './pos-sales-sync.js';

import type { PosSalesSyncAction, PosSalesSyncPending, PosSalesSyncStore } from './pos-sales-sync.js';

type ScopedDatabaseClient = DatabaseClient | DatabaseTransaction;

export class PosRepository implements PosSalesSyncStore {
  private readonly inventory = new InventoryStockService();
  private readonly finance = new PosFinanceLedgerService();

  private readonly shifts: ShiftService<unknown>;

  /**
   * F2-F1: o PDV vende o que está no catálogo novo (lido na transação da venda).
   * F5-D2: abrir, fechar, reabrir e sangria/suprimento do caminho antigo delegam ao serviço do turno (`shifts`), que trava
   * o turno (`FOR UPDATE`, T6), confere "só os seus" sob a trava, grava o histórico (eventos e fechamentos numerados,
   * só-inserção) e calcula em centavos. Padrão: Postgres; testes sem banco passam o serviço em memória.
   */
  constructor(
    private readonly database: DatabaseService,
    private readonly catalog: PosCatalogPort<ScopedDatabaseClient> = new DrizzlePosCatalogPort(),
    shifts?: ShiftService<unknown>,
  ) {
    this.shifts = shifts ?? new ShiftService(postgresShiftBackend(database) as ShiftBackend<unknown>);
  }

  /** F5-D2: o caminho antigo olha só o "Caixa 1" (com vários terminais, ele não pode escolher um turno qualquer). */
  async getCurrentRegister(scope: PosScope): Promise<PosCashRegister | null> {
    const row = await this.database.withTenantScope(scope, async (db) => this.getLatestRegisterRow(db, scope));
    return row ? toRegister(row) : null;
  }

  async openRegister(
    scope: PosScope,
    input: { operator: string; initialAmount: number; actorId: string; businessUnitId?: string },
  ): Promise<PosCashRegister> {
    const unit = input.businessUnitId ?? null;
    const ctx = this.legacyContext({ ...scope, businessUnitIds: unit ? [unit] : [] }, input.actorId, false);
    const shift = await this.legacy(() => this.shifts.legacyOpen(ctx, { businessUnitId: unit, operator: input.operator, initialAmountCents: toCents(input.initialAmount) }));
    return shiftToRegister(shift);
  }

  async closeRegister(
    scope: PosScope,
    input: { registerId: string; informedAmount: number; notes?: string; actorId: string; ownerOnly?: boolean },
  ): Promise<PosCashRegister> {
    const ctx = this.legacyContext(scope, input.actorId, input.ownerOnly === true);
    const shift = await this.legacy(() => this.shifts.legacyClose(ctx, input.registerId, {
      informedCashCents: toCents(input.informedAmount), ...(input.notes ? { notes: input.notes } : {}),
    }));
    return shiftToRegister(shift);
  }

  async reopenRegister(
    scope: PosScope,
    input: { registerId: string; actorId: string; ownerOnly?: boolean },
  ): Promise<PosCashRegister> {
    const ctx = this.legacyContext(scope, input.actorId, input.ownerOnly === true);
    return shiftToRegister(await this.legacy(() => this.shifts.legacyReopen(ctx, input.registerId)));
  }

  /** Contexto do caminho antigo: turno alheio para "só os seus" → 403 ACCESS_OWN_ONLY (contrato do FIX-F5-O0). */
  private legacyContext(scope: PosScope, actorId: string, ownerOnly: boolean): PosActorContext {
    const businessUnitIds = [...new Set(scope.businessUnitIds ?? (scope.businessUnitId ? [scope.businessUnitId] : []))];
    return { scope: { tenantId: scope.tenantId, companyId: scope.companyId, businessUnitIds }, actorId, ownerOnly, foreignShift: 'forbidden' };
  }

  /** Códigos publicados das rotas antigas (até a L1) para os casos que já existiam; o resto vem do serviço do turno. */
  private async legacy<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof ShiftError)) throw error;
      if (error.code === 'POS_SHIFT_NOT_FOUND') throw new PosError('POS_REGISTER_NOT_FOUND', 'Caixa não encontrado nesta empresa. Atualize a tela e confira o caixa.', 404);
      if (error.code === 'POS_SHIFT_ALREADY_OPEN') throw new PosError('POS_REGISTER_ALREADY_OPEN', 'Já existe um caixa aberto neste terminal. Feche o caixa atual antes de abrir outro.', 409);
      if (error.code === 'POS_SHIFT_CLOSED') throw new PosError('POS_REGISTER_NOT_OPEN', 'Este caixa não está aberto. Abra um caixa para continuar.', 409);
      throw error;
    }
  }

  async listSales(scope: PosScope): Promise<PosSale[]> {
    return this.database.withTenantScope(scope, async (db) => {
      const rows = await db.select()
        .from(posSales)
        .where(and(
          eq(posSales.tenantId, scope.tenantId),
          eq(posSales.companyId, scope.companyId),
          visibleUnitCondition(posSales.businessUnitId, scope),
          isNull(posSales.deletedAt),
        ))
        .orderBy(desc(posSales.createdAt))
        .execute();
      return this.hydrateSales(db, rows);
    });
  }

  async finalizeSale(scope: PosScope, input: PosFinalizeSaleInput): Promise<PosSale> {
    return this.database.withTenantScope(scope, async (db) => {
      const existing = await this.getIdempotentSale(db, scope, input.idempotencyKey, input.businessUnitId);
      if (existing) return existing;

      const candidate = await this.getOpenRegisterRow(db, scope);
      if (!candidate) {
        throw new PosError('POS_REGISTER_REQUIRED', 'É preciso um caixa aberto para vender. Abra o caixa e tente de novo.', 409);
      }
      if (candidate.businessUnitId && input.businessUnitId && candidate.businessUnitId !== input.businessUnitId) {
        throw new PosError('POS_BUSINESS_UNIT_MISMATCH', 'O caixa aberto é de outra unidade de negócio. Escolha a unidade do caixa e tente de novo.', 409);
      }
      // F5-D2: o turno é travado (FOR SHARE) e conferido de novo — estado e "só os seus" — ANTES da primeira gravação
      // (a venda antiga já tomava a trava do turno pela FK de pos_sales nesse ponto, antes do estoque; a D3 troca este
      // caminho pela venda v2, que trava o turno por último). Fechamento ou sangria em andamento (FOR UPDATE) fazem a
      // venda esperar; se o turno fechou ou entrou em fechamento, 409 — a venda não cai num turno fechado.
      const register = await this.lockRegisterForSale(db, scope, candidate.id, input);
      const saleBusinessUnitId = register.businessUnitId ?? input.businessUnitId;
      // F2-F1: cada item tem que estar ativo no catálogo da empresa (422 POS_PRODUCT_NOT_FOUND, nada
      // gravado); o nome gravado é o do catálogo, o preço é o cobrado no caixa.
      const items: PosSaleItem[] = (await resolvePosSaleItems(this.catalog, scope, input.items, db))
        .map(({ sellable: _sellable, ...item }) => item);
      const idempotencyRows = await db.insert(posFinalizeIdempotency).values({
        id: randomUUID(),
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        ...(saleBusinessUnitId ? { businessUnitId: saleBusinessUnitId } : {}),
        idempotencyKey: input.idempotencyKey,
        createdBy: input.actorId,
        createdAt: new Date(),
      }).onConflictDoNothing().returning().execute();

      if (!idempotencyRows[0]) {
        const concurrent = await this.getIdempotentSale(db, scope, input.idempotencyKey, saleBusinessUnitId);
        if (concurrent) return concurrent;
        throw new PosError('POS_FINALIZE_IN_PROGRESS', 'Esta venda já está sendo gravada. Aguarde alguns segundos e confira a lista de vendas.', 409);
      }

      const now = new Date();
      const saleId = randomUUID();
      await db.insert(posSales).values({
        id: saleId,
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        ...(saleBusinessUnitId ? { businessUnitId: saleBusinessUnitId } : {}),
        registerId: register.id,
        ...(input.clientId ? { clientId: input.clientId } : {}),
        ...(input.vendor ? { vendor: input.vendor } : {}),
        ...(input.observations ? { observations: input.observations } : {}),
        discount: toMoney(input.discount),
        subtotal: toMoney(input.subtotal),
        total: toMoney(input.total),
        status: 'concluida',
        synced: true,
        createdBy: input.actorId,
        updatedBy: input.actorId,
        createdAt: now,
        updatedAt: now,
      }).execute();

      await db.insert(posSaleItems).values(items.map((item) => ({
        id: randomUUID(),
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        saleId,
        productId: item.productId,
        name: item.name,
        unitPrice: toMoney(item.unitPrice),
        quantity: toQuantity(item.quantity),
        discount: toMoney(item.discount ?? 0),
        createdAt: now,
      }))).execute();

      await db.insert(posSalePayments).values(input.payments.map((payment) => ({
        id: randomUUID(),
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        saleId,
        method: payment.method,
        amount: toMoney(payment.amount),
        ...(payment.installments ? { installments: String(payment.installments) } : {}),
        createdAt: now,
      }))).execute();

      const cashAmount = cashPaymentTotal(input.payments);
      if (cashAmount > 0) {
        await this.insertCashMovement(db, scope, {
          registerId: register.id,
          saleId,
          ...(saleBusinessUnitId ? { businessUnitId: saleBusinessUnitId } : {}),
          type: 'venda',
          amount: cashAmount,
          reason: `Venda PDV ${saleId}`,
          operator: input.vendor ?? register.operator,
          actorId: input.actorId,
          createdAt: now,
        });
      }

      const inventoryEffectKey = buildPosOutboxEffectKey({
        ...scope,
        ...(saleBusinessUnitId ? { businessUnitId: saleBusinessUnitId } : {}),
        saleId,
        integration: 'inventory',
      });
      const inventoryEffect = await this.inventory.decrementForPosSale({
        db,
        ...scope,
        ...(saleBusinessUnitId ? { businessUnitId: saleBusinessUnitId } : {}),
        saleId,
        effectKey: inventoryEffectKey,
        items,
        actorId: input.actorId,
        reason: 'Venda PDV',
      });
      const financeEffectKey = buildPosOutboxEffectKey({ ...scope, ...(saleBusinessUnitId ? { businessUnitId: saleBusinessUnitId } : {}), saleId, integration: 'finance' });
      await this.finance.recordSale({
        db, ...scope, ...(saleBusinessUnitId ? { businessUnitId: saleBusinessUnitId } : {}), saleId, effectKey: financeEffectKey, payments: input.payments,
        total: input.total, actorId: input.actorId, clientId: input.clientId,
      });

      await db.insert(posSaleIntegrationOutbox).values([
        {
          id: randomUUID(),
          tenantId: scope.tenantId,
          companyId: scope.companyId,
          ...(saleBusinessUnitId ? { businessUnitId: saleBusinessUnitId } : {}),
          saleId,
          integration: 'inventory',
          effectKey: inventoryEffectKey,
          status: 'processed',
          payload: { reason: 'Venda PDV', items: inventoryEffect.items, lowStockProductIds: inventoryEffect.lowStockProductIds },
          createdAt: now,
          processedAt: now,
        },
        {
          id: randomUUID(),
          tenantId: scope.tenantId,
          companyId: scope.companyId,
          ...(saleBusinessUnitId ? { businessUnitId: saleBusinessUnitId } : {}),
          saleId,
          integration: 'finance',
          effectKey: financeEffectKey,
          status: 'processed',
          payload: { origin: 'pdv', total: input.total, clientId: input.clientId ?? null },
          createdAt: now,
          processedAt: now,
        },
      ]).execute();

      // F2-FIX13: a venda vai para Vendas (espelho + comissão) depois do commit; a pendência nasce aqui,
      // na transação da venda — se o passo de depois falhar, ela fica e é refeita (pos-sales-sync.ts).
      await this.registerSalesSync(db, scope, { saleId, action: 'espelhar', actorId: input.actorId, businessUnitId: saleBusinessUnitId });

      await db.update(posFinalizeIdempotency).set({ saleId }).where(and(
        eq(posFinalizeIdempotency.id, idempotencyRows[0].id),
        eq(posFinalizeIdempotency.tenantId, scope.tenantId),
        eq(posFinalizeIdempotency.companyId, scope.companyId),
        saleBusinessUnitId ? eq(posFinalizeIdempotency.businessUnitId, saleBusinessUnitId) : isNull(posFinalizeIdempotency.businessUnitId),
      )).execute();

      const sale = await this.getSaleById(db, scope, saleId);
      if (!sale) {
        throw new PosError('POS_SALE_WRITE_FAILED', 'A venda foi gravada, mas não foi possível lê-la de volta. Atualize a tela antes de tentar de novo.', 500);
      }

      return sale;
    });
  }

  async lowStockProductsForSale(scope: PosScope, saleId: string, businessUnitId?: string): Promise<string[]> {
    const effectKey = buildPosOutboxEffectKey({ ...scope, ...(businessUnitId ? { businessUnitId } : {}), saleId, integration: 'inventory' });
    const result = await this.database.withTenantScope(scope, async (db) => db.execute(sql`
      SELECT payload
      FROM pos_sale_integration_outbox
      WHERE tenant_id = ${scope.tenantId}
        AND company_id = ${scope.companyId}
        ${businessUnitId ? sql`AND business_unit_id = ${businessUnitId}::uuid` : sql`AND business_unit_id IS NULL`}
        AND sale_id = ${saleId}::uuid
        AND integration = 'inventory'
        AND effect_key = ${effectKey}
      LIMIT 1
    `));
    const payload = result.rows[0]?.payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return [];
    const ids = (payload as Record<string, unknown>).lowStockProductIds;
    return Array.isArray(ids) ? [...new Set(ids.filter((id): id is string => typeof id === 'string'))] : [];
  }

  async cancelSale(scope: PosScope, input: PosCancelSaleInput): Promise<PosSale> {
    return this.database.withTenantScope(scope, async (db) => {
      // F5-D2: T1 = a venda, travada (FOR UPDATE): duas conexões cancelando a mesma venda → a segunda espera e devolve a
      // venda já cancelada (um estorno só).
      const saleRow = await this.lockSaleRow(db, scope, input.id);
      const sale = saleRow ? (await this.hydrateSales(db, [saleRow]))[0] : undefined;
      if (!saleRow || !sale) {
        throw new PosError('POS_SALE_NOT_FOUND', 'Venda do caixa não encontrada nesta empresa. Atualize a lista de vendas.', 404);
      }
      if (sale.status === 'cancelada') {
        return sale;
      }
      // F4-H1: venda com NFC-e viva não cancela no caixa (409 SALE_LOCKED_BY_FISCAL_DOCUMENT).
      await assertPosSaleWithoutLiveFiscalDocument(db, scope, sale.id);

      // F5-D2 (ADR-0008 §2.2/§2.3, corrige H8): o dinheiro devolvido sai do turno ATUAL do terminal da venda, nunca do
      // turno original já fechado; sem turno aberto → 409 POS_SHIFT_REQUIRED e nada é gravado (a transação é desfeita).
      // Ordem: o turno atual é travado ANTES do estorno de estoque, como a venda antiga (que trava o turno antes do
      // estoque); a D3 troca os dois caminhos juntos pela ordem da ADR (turno por último).
      const refundCents = cashRefundCents(sale.payments, saleRow.changeCents);
      if (refundCents > 0) {
        await this.shifts.refundCashForCancellationIn(db, this.legacyContext(scope, input.actorId, false), {
          originalShiftId: sale.registerId, saleId: sale.id, amountCents: refundCents, reason: input.reason, operator: input.operator,
        });
      }

      const now = new Date();
      const rows = await db.update(posSales).set({
        status: 'cancelada',
        cancelReason: input.reason,
        canceledAt: now,
        canceledBy: input.operator,
        updatedAt: now,
        updatedBy: input.actorId,
      }).where(and(
        eq(posSales.id, input.id),
        eq(posSales.tenantId, scope.tenantId),
        eq(posSales.companyId, scope.companyId),
        eq(posSales.status, 'concluida'),
        isNull(posSales.deletedAt),
      )).returning().execute();

      if (!rows[0]) {
        // FIX-F5-O2: a venda está travada (T1) e foi lida concluída; o UPDATE sem linha é inconsistência, nunca um
        // "já cancelada" a devolver em silêncio — o estorno em dinheiro acima já entrou nesta transação e seria gravado de
        // novo. Erro de domínio: a transação inteira é desfeita e quem chama relê a venda.
        throw new PosError('POS_SALE_CANCEL_CONFLICT', 'A venda mudou enquanto era cancelada. Atualize a tela e tente de novo.', 409);
      }

      const originalInventoryEffectKey = buildPosOutboxEffectKey({
        ...scope,
        ...(sale.businessUnitId ? { businessUnitId: sale.businessUnitId } : {}),
        saleId: sale.id,
        integration: 'inventory',
      });
      const inventoryReversalEffectKey = buildPosOutboxEffectKey({
        ...scope,
        ...(sale.businessUnitId ? { businessUnitId: sale.businessUnitId } : {}),
        saleId: sale.id,
        integration: 'inventory_reversal',
      });
      const inventoryItems = await this.inventoryItemsForReversal(db, scope, originalInventoryEffectKey, sale.items);
      await this.inventory.reversePosSale({
        db,
        ...scope,
        ...(sale.businessUnitId ? { businessUnitId: sale.businessUnitId } : {}),
        saleId: sale.id,
        effectKey: inventoryReversalEffectKey,
        originalEffectKey: originalInventoryEffectKey,
        items: inventoryItems,
        actorId: input.actorId,
        reason: input.reason,
      });
      const originalFinanceEffectKey = buildPosOutboxEffectKey({ ...scope, ...(sale.businessUnitId ? { businessUnitId: sale.businessUnitId } : {}), saleId: sale.id, integration: 'finance' });
      const financeReversalEffectKey = buildPosOutboxEffectKey({ ...scope, ...(sale.businessUnitId ? { businessUnitId: sale.businessUnitId } : {}), saleId: sale.id, integration: 'finance_reversal' });
      await this.finance.reverseSale({
        db, ...scope, ...(sale.businessUnitId ? { businessUnitId: sale.businessUnitId } : {}), saleId: sale.id, effectKey: financeReversalEffectKey,
        originalEffectKey: originalFinanceEffectKey, payments: sale.payments, total: sale.total,
        actorId: input.actorId, clientId: sale.clientId, reason: input.reason,
      });

      await db.insert(posSaleIntegrationOutbox).values([
        {
          id: randomUUID(),
          tenantId: scope.tenantId,
          companyId: scope.companyId,
          ...(sale.businessUnitId ? { businessUnitId: sale.businessUnitId } : {}),
          saleId: sale.id,
          integration: 'inventory_reversal',
          effectKey: inventoryReversalEffectKey,
          status: 'processed',
          payload: { reason: input.reason, items: inventoryItems },
          createdAt: now,
          processedAt: now,
        },
        {
          id: randomUUID(),
          tenantId: scope.tenantId,
          companyId: scope.companyId,
          ...(sale.businessUnitId ? { businessUnitId: sale.businessUnitId } : {}),
          saleId: sale.id,
          integration: 'finance_reversal',
          effectKey: financeReversalEffectKey,
          status: 'processed',
          payload: { reason: input.reason, total: -sale.total, clientId: sale.clientId ?? null },
          createdAt: now,
          processedAt: now,
        },
      ]).execute();

      // F2-FIX13: o cancelamento do espelho em Vendas (e o estorno da comissão) fica pendente aqui.
      await this.registerSalesSync(db, scope, { saleId: sale.id, action: 'cancelar', actorId: input.actorId, businessUnitId: sale.businessUnitId });

      const updated = await this.getSaleById(db, scope, required(rows).id);
      if (!updated) {
        throw new PosError('POS_SALE_WRITE_FAILED', 'O cancelamento foi gravado, mas não foi possível ler a venda de volta. Atualize a tela.', 500);
      }

      return updated;
    });
  }

  async listCashMovements(scope: PosScope): Promise<PosCashMovement[]> {
    const rows = await this.database.withTenantScope(scope, async (db) => db.select()
        .from(posCashMovements)
        .where(and(
          eq(posCashMovements.tenantId, scope.tenantId),
          eq(posCashMovements.companyId, scope.companyId),
          visibleUnitCondition(posCashMovements.businessUnitId, scope),
          isNull(posCashMovements.deletedAt),
        ))
        .orderBy(desc(posCashMovements.createdAt))
        .execute());

    return rows.filter(isManualMovementRow).map(toCashMovement);
  }

  private async inventoryItemsForReversal(db: ScopedDatabaseClient, scope: PosScope, effectKey: string, fallback: PosSaleItem[]): Promise<PosSaleItem[]> {
    const rows = await db.select({ payload: posSaleIntegrationOutbox.payload }).from(posSaleIntegrationOutbox).where(and(
      eq(posSaleIntegrationOutbox.tenantId, scope.tenantId), eq(posSaleIntegrationOutbox.companyId, scope.companyId),
      eq(posSaleIntegrationOutbox.effectKey, effectKey), eq(posSaleIntegrationOutbox.integration, 'inventory'),
    )).limit(1).execute();
    return parseInventorySnapshot(rows[0]?.payload) ?? fallback;
  }

  async createCashMovement(
    scope: PosScope,
    input: {
      type: PosCashMovementType;
      amount: number;
      reason?: string;
      operator: string;
      actorId: string;
      businessUnitId?: string;
      ownerOnly?: boolean;
    },
  ): Promise<PosCashMovement> {
    // Preparar fora: qual é o turno aberto do "Caixa 1" (leitura curta). Conferir dentro: o serviço do turno trava o
    // turno (FOR UPDATE), confere de novo estado e "só os seus" e recalcula o dinheiro sob a trava (F5-D2).
    const register = await this.database.withTenantScope(scope, async (db) => this.getOpenRegisterRow(db, scope));
    if (!register) {
      throw new PosError('POS_REGISTER_REQUIRED', 'É preciso um caixa aberto para lançar sangria ou suprimento. Abra o caixa e tente de novo.', 409);
    }
    if (register.businessUnitId && input.businessUnitId && register.businessUnitId !== input.businessUnitId) {
      throw new PosError('POS_BUSINESS_UNIT_MISMATCH', 'O caixa aberto é de outra unidade de negócio. Escolha a unidade do caixa e tente de novo.', 409);
    }
    const ctx = this.legacyContext(scope, input.actorId, input.ownerOnly === true);
    const movement = await this.legacy(() => this.shifts.legacyCashMovement(ctx, register.id, {
      type: input.type, amountCents: toCents(input.amount), operator: input.operator, ...(input.reason ? { reason: input.reason } : {}),
    }));
    return {
      id: movement.id,
      registerId: movement.shiftId,
      ...(register.businessUnitId ? { businessUnitId: register.businessUnitId } : {}),
      type: movement.type,
      amount: legacyReais(movement.amountCents),
      ...(movement.reason ? { reason: movement.reason } : {}),
      operator: input.operator,
      createdAt: movement.createdAt,
    };
  }

  /* ----------------------------------------------------------------------------------------------
   * F2-FIX13: pendência da venda do PDV para Vendas (pos_sale_sales_sync)
   * -------------------------------------------------------------------------------------------- */

  private async registerSalesSync(
    db: ScopedDatabaseClient,
    scope: PosScope,
    input: { saleId: string; action: PosSalesSyncAction; actorId: string; businessUnitId?: string | null | undefined },
  ): Promise<void> {
    await db.execute(sql`
      INSERT INTO public.pos_sale_sales_sync (tenant_id, company_id, business_unit_id, sale_id, action, created_by, updated_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${input.businessUnitId ?? null}::uuid, ${input.saleId}::uuid, ${input.action}, ${input.actorId}, ${input.actorId})
      ON CONFLICT (tenant_id, company_id, sale_id, action) DO NOTHING
    `);
  }

  /** Pendências da empresa (das unidades de quem pede), as mais antigas primeiro. */
  async listPendingSalesSync(scope: PosScope, limit: number): Promise<PosSalesSyncPending[]> {
    const result = await this.database.withTenantScope(scope, async (db) => db.execute(sql`
      SELECT sale_id::text AS sale_id, action
        FROM public.pos_sale_sales_sync
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND status = 'pendente'
         AND ${visibleUnitSql(scope)}
       ORDER BY created_at, CASE action WHEN 'espelhar' THEN 0 ELSE 1 END, sale_id
       LIMIT ${Math.max(1, Math.min(100, Math.trunc(limit)))}
    `));
    return (result.rows as Array<{ sale_id: string; action: PosSalesSyncAction }>).map((row) => ({ saleId: row.sale_id, action: row.action }));
  }

  /** Feita: a pendência fecha e a tarefa aberta por uma falha anterior vira concluída. */
  async completeSalesSync(scope: PosScope, item: PosSalesSyncPending & { actorId: string }): Promise<void> {
    const taskId = posSalesSyncTaskId(scope, item.saleId, item.action);
    await this.database.withTenantScope(scope, async (db) => {
      await db.execute(sql`
        UPDATE public.pos_sale_sales_sync
           SET status = 'feito', processed_at = now(), updated_at = now(), updated_by = ${item.actorId}
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
           AND sale_id = ${item.saleId}::uuid AND action = ${item.action} AND status = 'pendente'
      `);
      await db.execute(sql`
        UPDATE public.workspace_records
           SET data = data || '{"status":"done"}'::jsonb, updated_at = now(), updated_by = ${item.actorId}
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
           AND id = ${taskId}::uuid AND resource = 'tasks' AND deleted_at IS NULL AND data ->> 'status' = 'open'
      `);
    });
  }

  /**
   * Falhou: a pendência fica, conta a tentativa e guarda só o código do erro; abre UMA tarefa (id HKDF
   * da venda e da ação) para quem opera. Na tarefa vai só o número curto da venda e o código.
   */
  async failSalesSync(scope: PosScope, item: PosSalesSyncPending & { actorId: string; code: string }): Promise<void> {
    const taskId = posSalesSyncTaskId(scope, item.saleId, item.action);
    const code = item.code.slice(0, 100);
    const short = item.saleId.slice(0, 8);
    const cancel = item.action === 'cancelar';
    const now = new Date();
    const data = {
      type: 'pdv_vendas_pendente',
      title: cancel ? `Cancelamento da venda ${short} do PDV não chegou a Vendas` : `Venda ${short} do PDV não chegou a Vendas`,
      description: (cancel
        ? 'O cancelamento foi gravado no caixa, mas o espelho em Vendas ainda não foi cancelado e a comissão ainda não foi estornada.'
        : 'A venda foi gravada no caixa, mas ainda não está em Vendas e a comissão ainda não foi calculada.')
        + ` O sistema tenta de novo na próxima venda, no próximo cancelamento e no fechamento do caixa. Código: ${code}. Se continuar, chame o suporte.`,
      status: 'open',
      priority: 'alta',
      source: 'pdv',
      ownerId: item.actorId,
      saleId: item.saleId,
      action: item.action,
      code,
    };
    await this.database.withTenantScope(scope, async (db) => {
      await db.execute(sql`
        UPDATE public.pos_sale_sales_sync
           SET attempts = attempts + 1, last_error_code = ${code}, updated_at = now(), updated_by = ${item.actorId}
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
           AND sale_id = ${item.saleId}::uuid AND action = ${item.action} AND status = 'pendente'
      `);
      await db.execute(sql`
        INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by, created_at, updated_at)
        VALUES (${taskId}::uuid, ${scope.tenantId}, ${scope.companyId}, 'tasks', ${JSON.stringify(data)}::jsonb, ${item.actorId}, ${item.actorId}, ${now}, ${now})
        ON CONFLICT (id) DO NOTHING
      `);
    });
  }

  /** A venda como esta unidade vê (para o reprocesso). */
  async getSaleForSync(scope: PosScope, saleId: string): Promise<PosSale | null> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(saleId)) return null;
    return (await this.database.withTenantScope(scope, async (db) => this.getSaleById(db, scope, saleId))) ?? null;
  }

  async getIntegrationOutboxStatus(scope: PosScope): Promise<PosOutboxDiagnostic> {
    const rows = await this.database.withTenantScope(scope, async (db) => db.select()
      .from(posSaleIntegrationOutbox)
      .where(and(
        eq(posSaleIntegrationOutbox.tenantId, scope.tenantId),
        eq(posSaleIntegrationOutbox.companyId, scope.companyId),
        visibleUnitCondition(posSaleIntegrationOutbox.businessUnitId, scope),
      ))
      .orderBy(desc(posSaleIntegrationOutbox.createdAt))
      .execute()) as PosSaleIntegrationOutboxRow[];

    return buildPosOutboxDiagnostic(rows);
  }

  private async getLatestRegisterRow(
    db: ScopedDatabaseClient,
    scope: PosScope,
  ): Promise<PosCashRegisterRow | undefined> {
    const rows = await db.select()
      .from(posCashRegisters)
      .where(and(
        eq(posCashRegisters.tenantId, scope.tenantId),
        eq(posCashRegisters.companyId, scope.companyId),
        visibleUnitCondition(posCashRegisters.businessUnitId, scope),
        isNull(posCashRegisters.deletedAt),
        legacyTerminalCondition(),
      ))
      .orderBy(desc(posCashRegisters.openedAt), desc(posCashRegisters.id))
      .limit(1)
      .execute();

    return rows[0];
  }

  /**
   * F5-D2: turno aberto (ou em fechamento, para responder 409 POS_SHIFT_CLOSING) do "Caixa 1" visível. Sem os índices
   * antigos, mais de um terminal da unidade pode ter turno aberto; o caminho antigo não conhece terminal e fica no
   * "Caixa 1" (ADR-0008 §2.1), até a D3/L1.
   */
  private async getOpenRegisterRow(
    db: ScopedDatabaseClient,
    scope: PosScope,
  ): Promise<PosCashRegisterRow | undefined> {
    const rows = await db.select()
      .from(posCashRegisters)
      .where(and(
        eq(posCashRegisters.tenantId, scope.tenantId),
        eq(posCashRegisters.companyId, scope.companyId),
        visibleUnitCondition(posCashRegisters.businessUnitId, scope),
        inArray(posCashRegisters.status, ['aberto', 'fechando']),
        isNull(posCashRegisters.closedAt),
        isNull(posCashRegisters.deletedAt),
        legacyTerminalCondition(),
      ))
      .orderBy(desc(posCashRegisters.openedAt), desc(posCashRegisters.id))
      .limit(1)
      .execute();

    return rows[0];
  }

  /**
   * F5-D2: a venda antiga trava o turno escolhido (FOR SHARE) e reconfere, sob a trava, o estado (fechando → 409
   * POS_SHIFT_CLOSING; fechado → 409 POS_SHIFT_CLOSED) e o dono ("só os seus": turno de outro → 403 ACCESS_OWN_ONLY).
   */
  private async lockRegisterForSale(
    db: ScopedDatabaseClient,
    scope: PosScope,
    registerId: string,
    input: Pick<PosFinalizeSaleInput, 'actorId' | 'ownerOnly'>,
  ): Promise<PosCashRegisterRow> {
    const rows = await db.select()
      .from(posCashRegisters)
      .where(and(
        eq(posCashRegisters.id, registerId),
        eq(posCashRegisters.tenantId, scope.tenantId),
        eq(posCashRegisters.companyId, scope.companyId),
        isNull(posCashRegisters.deletedAt),
      ))
      .for('share')
      .execute();
    const register = rows[0];
    if (!register) {
      throw new PosError('POS_REGISTER_REQUIRED', 'É preciso um caixa aberto para vender. Abra o caixa e tente de novo.', 409);
    }
    if (input.ownerOnly === true && register.createdBy !== input.actorId) {
      throw new AccessDeniedError('ACCESS_OWN_ONLY', accessDeniedMessage('ACCESS_OWN_ONLY', { resource: 'pos', action: 'create' }));
    }
    if (register.status === 'fechando') throw new ShiftError('POS_SHIFT_CLOSING');
    if (register.status !== 'aberto' || register.closedAt) throw new ShiftError('POS_SHIFT_CLOSED');
    return register;
  }

  private async getSaleById(
    db: ScopedDatabaseClient,
    scope: PosScope,
    saleId: string,
  ): Promise<PosSale | undefined> {
    const rows = await db.select()
      .from(posSales)
      .where(and(
        eq(posSales.id, saleId),
        eq(posSales.tenantId, scope.tenantId),
        eq(posSales.companyId, scope.companyId),
        visibleUnitCondition(posSales.businessUnitId, scope),
        isNull(posSales.deletedAt),
      ))
      .execute();

    const sale = rows[0];
    if (!sale) return undefined;
    return (await this.hydrateSales(db, [sale]))[0];
  }

  /** F5-D2: a venda travada para o cancelamento (T1, `FOR UPDATE`); lida de novo depois da espera. */
  private async lockSaleRow(db: ScopedDatabaseClient, scope: PosScope, saleId: string): Promise<PosSaleRow | undefined> {
    const rows = await db.select()
      .from(posSales)
      .where(and(
        eq(posSales.id, saleId),
        eq(posSales.tenantId, scope.tenantId),
        eq(posSales.companyId, scope.companyId),
        visibleUnitCondition(posSales.businessUnitId, scope),
        isNull(posSales.deletedAt),
      ))
      .for('update')
      .execute();
    return rows[0];
  }

  private async getIdempotentSale(
    db: ScopedDatabaseClient,
    scope: PosScope,
    idempotencyKey: string,
    businessUnitId?: string | null,
  ): Promise<PosSale | undefined> {
    const rows = await db.select()
      .from(posFinalizeIdempotency)
      .where(and(
        eq(posFinalizeIdempotency.tenantId, scope.tenantId),
        eq(posFinalizeIdempotency.companyId, scope.companyId),
        eq(posFinalizeIdempotency.idempotencyKey, idempotencyKey),
        businessUnitId === undefined
          ? visibleUnitCondition(posFinalizeIdempotency.businessUnitId, scope)
          : businessUnitId === null
            ? isNull(posFinalizeIdempotency.businessUnitId)
            : eq(posFinalizeIdempotency.businessUnitId, businessUnitId),
      ))
      .execute();
    const saleId = rows[0]?.saleId;
    return saleId ? this.getSaleById(db, scope, saleId) : undefined;
  }

  private async hydrateSales(db: ScopedDatabaseClient, rows: PosSaleRow[]): Promise<PosSale[]> {
    if (rows.length === 0) return [];

    const saleIds = rows.map((row) => row.id);
    const itemRows = await db.select()
      .from(posSaleItems)
      .where(inArray(posSaleItems.saleId, saleIds))
      .execute();
    const paymentRows = await db.select()
      .from(posSalePayments)
      .where(inArray(posSalePayments.saleId, saleIds))
      .execute();

    const itemsBySale = groupBySaleId(itemRows.map(toSaleItemWithId));
    const paymentsBySale = groupBySaleId(paymentRows.map(toSalePaymentWithId));

    return rows.map((row) => toSale(
      row,
      itemsBySale.get(row.id) ?? [],
      paymentsBySale.get(row.id) ?? [],
    ));
  }

  private async insertCashMovement(
    db: ScopedDatabaseClient,
    scope: PosScope,
    input: {
      registerId: string;
      saleId?: string;
      businessUnitId?: string;
      type: PosInternalCashMovementType;
      amount: number;
      reason?: string;
      operator: string;
      actorId: string;
      createdAt: Date;
    },
  ): Promise<PosCashMovementRow> {
    const rows = await db.insert(posCashMovements).values({
      id: randomUUID(),
      tenantId: scope.tenantId,
      companyId: scope.companyId,
      ...(input.businessUnitId ? { businessUnitId: input.businessUnitId } : {}),
      registerId: input.registerId,
      ...(input.saleId ? { saleId: input.saleId } : {}),
      type: input.type,
      amount: toMoney(input.amount),
      ...(input.reason ? { reason: input.reason } : {}),
      operator: input.operator,
      createdBy: input.actorId,
      createdAt: input.createdAt,
    }).returning().execute();

    return required(rows);
  }
}

function toRegister(row: PosCashRegisterRow): PosCashRegister {
  return {
    id: row.id,
    ...(row.businessUnitId ? { businessUnitId: row.businessUnitId } : {}),
    operator: row.operator,
    openedAt: row.openedAt.toISOString(),
    ...(row.closedAt ? { closedAt: row.closedAt.toISOString() } : {}),
    initialAmount: fromNumeric(row.initialAmount),
    ...(row.expectedAmount !== null ? { expectedAmount: fromNumeric(row.expectedAmount) } : {}),
    ...(row.informedAmount !== null ? { informedAmount: fromNumeric(row.informedAmount) } : {}),
    ...(row.difference !== null ? { difference: fromNumeric(row.difference) } : {}),
    ...(row.notes ? { notes: row.notes } : {}),
    status: row.status as PosCashRegister['status'],
  };
}

/**
 * F5-D2: turno (centavos) → formato das rotas antigas (reais em número). `cents / 100` divide dois inteiros exatos e dá o
 * mesmo número que o texto decimal do banco daria (o caminho antigo devolvia `Number('75.25')`); só para a resposta.
 */
function legacyReais(cents: number): number {
  return cents / 100;
}

function shiftToRegister(shift: Shift): PosCashRegister {
  return {
    id: shift.id,
    ...(shift.businessUnitId ? { businessUnitId: shift.businessUnitId } : {}),
    operator: shift.operator,
    openedAt: shift.openedAt,
    ...(shift.closedAt ? { closedAt: shift.closedAt } : {}),
    initialAmount: legacyReais(shift.initialAmountCents),
    ...(shift.expectedAmountCents !== null ? { expectedAmount: legacyReais(shift.expectedAmountCents) } : {}),
    ...(shift.informedAmountCents !== null ? { informedAmount: legacyReais(shift.informedAmountCents) } : {}),
    ...(shift.differenceCents !== null ? { difference: legacyReais(shift.differenceCents) } : {}),
    status: shift.status,
  };
}

/** F5-D2: só turnos do "Caixa 1" do caminho antigo (terminal `is_legacy_default`). */
function legacyTerminalCondition() {
  return sql`EXISTS (SELECT 1 FROM public.pos_terminals AS legacy_terminal
    WHERE legacy_terminal.tenant_id = ${posCashRegisters.tenantId} AND legacy_terminal.company_id = ${posCashRegisters.companyId}
      AND legacy_terminal.id = ${posCashRegisters.terminalId} AND legacy_terminal.is_legacy_default)`;
}

function toSale(row: PosSaleRow, items: PosSaleItem[], payments: PosSalePayment[]): PosSale {
  return {
    id: row.id,
    registerId: row.registerId,
    ...(row.businessUnitId ? { businessUnitId: row.businessUnitId } : {}),
    ...(row.clientId ? { clientId: row.clientId } : {}),
    ...(row.vendor ? { vendor: row.vendor } : {}),
    ...(row.observations ? { observations: row.observations } : {}),
    items,
    discount: fromNumeric(row.discount),
    subtotal: fromNumeric(row.subtotal),
    total: fromNumeric(row.total),
    payments,
    createdAt: row.createdAt.toISOString(),
    status: row.status as PosSale['status'],
    ...(row.cancelReason ? { cancelReason: row.cancelReason } : {}),
    ...(row.canceledAt ? { canceledAt: row.canceledAt.toISOString() } : {}),
    ...(row.canceledBy ? { canceledBy: row.canceledBy } : {}),
    synced: row.synced,
  };
}

function toSaleItemWithId(row: PosSaleItemRow): PosSaleItem & { saleId: string } {
  return {
    saleId: row.saleId,
    productId: row.productId,
    name: row.name,
    unitPrice: fromNumeric(row.unitPrice),
    quantity: fromNumeric(row.quantity),
    ...(fromNumeric(row.discount) > 0 ? { discount: fromNumeric(row.discount) } : {}),
  };
}

function toSalePaymentWithId(row: PosSalePaymentRow): PosSalePayment & { saleId: string } {
  return {
    saleId: row.saleId,
    method: row.method as PosPaymentMethod,
    amount: fromNumeric(row.amount),
    ...(row.installments !== null ? { installments: Number(row.installments) } : {}),
  };
}

function toCashMovement(row: PosCashMovementRow): PosCashMovement {
  return {
    id: row.id,
    registerId: row.registerId,
    ...(row.businessUnitId ? { businessUnitId: row.businessUnitId } : {}),
    type: row.type as PosCashMovementType,
    amount: fromNumeric(row.amount),
    ...(row.reason ? { reason: row.reason } : {}),
    operator: row.operator,
    createdAt: row.createdAt.toISOString(),
  };
}

function isManualMovementRow(row: PosCashMovementRow): boolean {
  return row.type === 'sangria' || row.type === 'suprimento';
}

function groupBySaleId<T extends { saleId: string }>(rows: T[]): Map<string, Omit<T, 'saleId'>[]> {
  const map = new Map<string, Omit<T, 'saleId'>[]>();
  for (const row of rows) {
    const { saleId, ...value } = row;
    map.set(saleId, [...(map.get(saleId) ?? []), value]);
  }
  return map;
}

function cashPaymentTotal(payments: PosSalePayment[]): number {
  return Number(payments
    .filter((payment) => payment.method === 'dinheiro')
    .reduce((total, payment) => total + payment.amount, 0)
    .toFixed(2));
}

/** F5-D2: dinheiro que volta ao cliente no cancelamento = Σ dinheiro entregue − troco da venda (em centavos). */
function cashRefundCents(payments: PosSalePayment[], changeCents: number): number {
  const cash = payments.filter((payment) => payment.method === 'dinheiro').reduce((total, payment) => total + toCents(payment.amount), 0);
  return Math.max(0, cash - changeCents);
}

function parseInventorySnapshot(payload: unknown): PosSaleItem[] | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const items = (payload as Record<string, unknown>).items;
  if (!Array.isArray(items) || items.length === 0) return undefined;
  const parsed: PosSaleItem[] = [];
  for (const value of items) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const item = value as Record<string, unknown>;
    if (typeof item.productId !== 'string' || typeof item.name !== 'string' || typeof item.unitPrice !== 'number' || typeof item.quantity !== 'number' || item.quantity <= 0) return undefined;
    parsed.push({ productId: item.productId, name: item.name, unitPrice: item.unitPrice, quantity: item.quantity, ...(typeof item.discount === 'number' ? { discount: item.discount } : {}) });
  }
  return parsed;
}

function toMoney(value: number): string {
  return value.toFixed(2);
}

function toQuantity(value: number): string {
  return value.toFixed(3);
}

function fromNumeric(value: string | number): number {
  return typeof value === 'number' ? value : Number(value);
}

function required<TRow>(rows: TRow[]): TRow {
  if (!rows[0]) {
    throw new PosError('POS_WRITE_FAILED', 'Não foi possível gravar no caixa. Atualize a tela e tente de novo.', 500);
  }

  return rows[0];
}

function visibleUnitCondition(
  column: AnyPgColumn,
  scope: PosScope,
): ReturnType<typeof eq> | ReturnType<typeof isNull> | ReturnType<typeof or> {
  if (scope.businessUnitId) return or(isNull(column), eq(column, scope.businessUnitId));
  const ids = [...new Set(scope.businessUnitIds ?? [])];
  if (ids.length > 0) return or(isNull(column), inArray(column, ids));
  return isNull(column);
}

/** F2-FIX13: a mesma regra de `visibleUnitCondition` em SQL cru (coluna business_unit_id). */
function visibleUnitSql(scope: PosScope) {
  if (scope.businessUnitId) return sql`(business_unit_id IS NULL OR business_unit_id = ${scope.businessUnitId}::uuid)`;
  const ids = [...new Set(scope.businessUnitIds ?? [])];
  if (ids.length > 0) return sql`(business_unit_id IS NULL OR business_unit_id::text IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)}))`;
  return sql`business_unit_id IS NULL`;
}
