import { and, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

import { formatBRL, toCents } from '../../../shared/src/money.js';
import { parseQuantityMachine } from '../../../shared/src/quantity.js';
import { PosError } from './pos.errors.js';
import { ShiftError, ShiftService, postgresShiftBackend } from './shifts/index.js';
import { buildPosOutboxDiagnostic, buildPosOutboxEffectKey } from './pos.integration-outbox.js';
import { DrizzlePosCatalogPort, posProductNotFound } from './pos-catalog.port.js';
import {
  SaleV2Error, SaleV2Service, computeSaleTotals, fitLegacyPayments, legacyPosSaleOf, legacySaleFingerprint, legacyScreenTotals, postgresSaleV2Backend,
} from './sales-v2/index.js';
import {
  posCashMovements,
  posCashRegisters,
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
import type { PosSaleV2ItemInput, SaleV2ActorContext } from './sales-v2/index.js';
import { posSalesSyncTaskId } from './pos-sales-sync.js';

import type { PosSalesSyncAction, PosSalesSyncPending, PosSalesSyncStore } from './pos-sales-sync.js';

type ScopedDatabaseClient = DatabaseClient | DatabaseTransaction;

export class PosRepository implements PosSalesSyncStore {
  private readonly shifts: ShiftService<unknown>;
  private readonly salesV2: SaleV2Service<unknown>;

  /**
   * F2-F1: o PDV vende o que está no catálogo novo.
   * F5-D2: abrir, fechar, reabrir e sangria/suprimento do caminho antigo delegam ao serviço do turno (`shifts`), que trava
   * o turno (`FOR UPDATE`, T6), confere "só os seus" sob a trava, grava o histórico (eventos e fechamentos numerados,
   * só-inserção) e calcula em centavos. Padrão: Postgres; testes sem banco passam o serviço em memória.
   * F5-D3: vender, cancelar e listar vendas do caminho antigo delegam à venda v2 (`salesV2`): o MESMO núcleo, a MESMA ordem de
   * travas (chave → cobrança → razão → turno por ÚLTIMO com `FOR SHARE`; no cancelamento, venda → razão → turno atual com
   * `FOR UPDATE`) e só as colunas `*_cents`. O catálogo passou a ser lido pela venda v2, fora da transação; o parâmetro
   * `catalog` fica na assinatura para quem já o passa.
   */
  constructor(
    private readonly database: DatabaseService,
    catalog: PosCatalogPort<ScopedDatabaseClient> = new DrizzlePosCatalogPort(),
    shifts?: ShiftService<unknown>,
    salesV2?: SaleV2Service<unknown>,
  ) {
    void catalog;
    this.shifts = shifts ?? new ShiftService(postgresShiftBackend(database) as ShiftBackend<unknown>);
    this.salesV2 = salesV2 ?? (new SaleV2Service(postgresSaleV2Backend(database)) as SaleV2Service<unknown>);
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

  /** F5-D3: delega à venda v2 (`ORDER BY created_at DESC, id DESC`, ordem estável); devolve no formato antigo (reais). */
  async listSales(scope: PosScope): Promise<PosSale[]> {
    return (await this.salesV2.listAll(this.legacySaleContext(scope, 'sistema:pdv-antigo', false))).map(legacyPosSaleOf);
  }

  /**
   * FIX-F5-O4c (M1): UMA venda pelo id, no formato antigo, para quem só precisa dela (devolução, comissão e conversão de
   * orçamento do PDV avançado) — sem a leitura completa de `listSales` (até 100 mil vendas; acima do teto, 422). O MESMO alcance
   * da lista antiga: o mesmo contexto (empresa + unidades da sessão; lista vazia = só vendas sem unidade), sem "só os seus" (a
   * lista antiga não aplicava). Inexistente, de outra empresa, de unidade fora do alcance ou id fora do formato → `undefined`.
   */
  async findSale(scope: PosScope, id: string): Promise<PosSale | undefined> {
    try {
      return legacyPosSaleOf(await this.salesV2.get(this.legacySaleContext(scope, 'sistema:pdv-antigo', false), id));
    } catch (error) {
      if (error instanceof SaleV2Error && error.code === 'POS_SALE_NOT_FOUND') return undefined;
      throw error;
    }
  }

  /**
   * F5-D3: a rota antiga vende pelo MESMO núcleo da venda v2 (`sales-v2`), com a MESMA ordem de travas: reivindicação da chave →
   * razão de estoque (T2–T5) → turno do "Caixa 1" com `FOR SHARE` por ÚLTIMO (T6) → inserções (T7). O que a rota antiga já
   * publicou continua: chave livre do cliente (agora com impressão digital: a mesma chave com outro corpo → 409
   * POS_IDEMPOTENCY_CONFLICT, ADR-0008 H9), pagamentos = total com folga de 1 centavo e sem troco (R-F5-14:
   * POS_FINANCE_ALLOCATION_MISMATCH), o preço cobrado no caixa (sem conferir o catálogo, como na F2-F1), estoque insuficiente
   * POS_INSUFFICIENT_STOCK, turno alheio para "só os seus" → 403 ACCESS_OWN_ONLY.
   */
  async finalizeSale(scope: PosScope, input: PosFinalizeSaleInput): Promise<PosSale> {
    // F2-F1: produto fora do catálogo (inclusive id que nem é UUID) → 422 POS_PRODUCT_NOT_FOUND, antes de qualquer gravação.
    for (const item of input.items) {
      if (!LEGACY_UUID.test(item.productId.trim())) throw posProductNotFound(item.productId);
    }
    const items: PosSaleV2ItemInput[] = input.items.map((item) => ({
      productId: item.productId.trim(), qtyMilli: legacyQtyMilli(item.quantity), unitPriceCents: toCents(item.unitPrice), discountCents: toCents(item.discount ?? 0),
    }));
    const fingerprint = legacySaleFingerprint({
      businessUnitId: input.businessUnitId ?? null, clientId: input.clientId ?? null, vendor: input.vendor ?? null, observations: input.observations ?? null,
      discount: toCents(input.discount), subtotal: toCents(input.subtotal), total: toCents(input.total),
      items: items.map((item) => [item.productId.toLowerCase(), item.qtyMilli, item.unitPriceCents, item.discountCents]),
      payments: input.payments.map((payment) => [payment.method, toCents(payment.amount), payment.installments ?? null]),
    });
    // Junção F5 onda 4 (comportamento publicado da F2): a repetição pela chave devolve a venda já gravada ANTES de procurar o
    // caixa aberto (o caixa pode ter fechado depois da 1ª tentativa); outro corpo com a mesma chave → 409.
    try {
      // F5-D3: o servidor calcula o dinheiro pelos itens (centavos, NBR 5891). Total ou subtotal informados que não batem com os
      // itens (além de 1 centavo do arredondamento em reais) → 422, nada gravado: a venda não fica com itens somando um valor e o
      // título e a nota outro (antes a rota gravava o total informado sem conferir). Conferido antes de qualquer leitura.
      // FIX-F5-O4 (M4): a tela antiga soma cada linha com o meio para CIMA (0,5 × R$ 5,25 = 2,63) e o servidor por meio-par
      // (2,62) — com empates em várias linhas a diferença passava de 1 centavo e a venda correta recebia 422. Aceita o que
      // bate (até 1 centavo) com o servidor OU com a mesma regra da tela; o que se GRAVA é sempre o total do servidor.
      const totals = computeSaleTotals(items, toCents(input.discount));
      const screen = legacyScreenTotals(items, toCents(input.discount));
      const near = (expected: { subtotalCents: number; totalCents: number }) =>
        Math.abs(expected.subtotalCents - toCents(input.subtotal)) <= 1 && Math.abs(expected.totalCents - toCents(input.total)) <= 1;
      if (!near(totals) && !near(screen)) {
        throw new PosError('POS_SALE_TOTAL_MISMATCH', 'O total da venda não bate com os itens (preço × quantidade, menos os descontos). Atualize o carrinho e confira os valores.', 422);
      }
      // FIX-F5-O4 (B1): a unidade do corpo primeiro, a da empresa como reserva e depois as unidades que a pessoa vê (a venda
      // pode ter sido reivindicada na unidade do caixa, que o corpo não traz).
      const context = this.legacySaleContext(scope, input.actorId, input.ownerOnly === true);
      const replayed = await this.salesV2.replayByKey(context, {
        businessUnitIds: [input.businessUnitId ?? null, null, ...[...(context.scope.businessUnitIds ?? [])].sort()], idempotencyKey: input.idempotencyKey, fingerprint,
      });
      if (replayed) return legacyPosSaleOf(replayed);
    } catch (error) {
      throw legacySaleError(error);
    }
    // Preparar fora: qual é o turno aberto do "Caixa 1" (leitura curta). Conferir dentro: a venda o trava por último.
    // FIX-F5-O4 (B1): com unidade no corpo, o caixa aberto DESSA unidade vem primeiro; o mais recente do alcance é a reserva.
    const candidate = await this.database.withTenantScope(scope, async (db) => (input.businessUnitId
      ? await this.getOpenRegisterRow(db, scope, input.businessUnitId)
      : undefined) ?? this.getOpenRegisterRow(db, scope));
    if (!candidate) {
      throw new PosError('POS_REGISTER_REQUIRED', 'É preciso um caixa aberto para vender. Abra o caixa e tente de novo.', 409);
    }
    if (candidate.businessUnitId && input.businessUnitId && candidate.businessUnitId !== input.businessUnitId) {
      throw new PosError('POS_BUSINESS_UNIT_MISMATCH', 'O caixa aberto é de outra unidade de negócio. Escolha a unidade do caixa e tente de novo.', 409);
    }
    if (!candidate.terminalId) {
      throw new PosError('POS_REGISTER_REQUIRED', 'É preciso um caixa aberto para vender. Abra o caixa e tente de novo.', 409);
    }
    try {
      // R-F5-14 / FIX-F5-O4b (M2): os pagamentos (sem troco no caminho antigo) são conferidos contra o total do SERVIDOR — folga
      // de 1 centavo para baixo; para cima, 1 centavo ou a sobra do empate da tela (que só sai do dinheiro; sem dinheiro, só 1
      // centavo sai do último pagamento) — e ajustados a ele, para a venda, os pagamentos gravados, o caixa e o título baterem
      // com o centavo (`fitLegacyPayments`). Fora disso → o código publicado (409 POS_FINANCE_ALLOCATION_MISMATCH).
      // FIX-F5-O4 (B2): parcelas só no crédito — a tela antiga guarda as parcelas ao trocar crédito por outra forma; aqui elas
      // saem (a impressão digital acima continua a do corpo recebido); na venda v2 a mesma coisa é 422.
      const informed = input.payments.map((payment) => ({
        method: payment.method, amountCents: toCents(payment.amount), ...(payment.installments && payment.method === 'credito' ? { installments: payment.installments } : {}),
      }));
      const serverTotal = computeSaleTotals(items, toCents(input.discount)).totalCents;
      const screenTotal = legacyScreenTotals(items, toCents(input.discount)).totalCents;
      const payments = fitLegacyPayments(informed, serverTotal, screenTotal);
      const sale = await this.salesV2.finalize(this.legacySaleContext(scope, input.actorId, input.ownerOnly === true), {
        deviceId: '', clientSaleId: '', terminalId: candidate.terminalId, shiftId: candidate.id,
        ...(input.clientId ? { clientId: input.clientId } : {}), ...(input.vendor ? { vendor: input.vendor } : {}),
        ...(input.observations ? { observations: input.observations } : {}),
        items, discountCents: toCents(input.discount),
        payments,
        changeCents: 0,
      }, { idempotencyKey: input.idempotencyKey, fingerprint, legacy: true });
      return legacyPosSaleOf(sale);
    } catch (error) {
      throw legacySaleError(error);
    }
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

  /**
   * F5-D3: o cancelamento da rota antiga usa o MESMO núcleo da venda v2, com a MESMA ordem de travas da venda: venda `FOR UPDATE`
   * (T1) → espelho e nota fiscal viva (F4-H1) → estorno de estoque pelo valor exato de cada saída (T3–T5) → turno ATUAL do
   * terminal com `FOR UPDATE` (T6, só com dinheiro a devolver; sem turno aberto → 409 POS_SHIFT_REQUIRED) → inserções (T7). A
   * rota antiga não tem prévia (`previewHash`): ela já exige `pos.delete` e o motivo; a venda v2 exige a prévia (regra 6).
   */
  async cancelSale(scope: PosScope, input: PosCancelSaleInput): Promise<PosSale> {
    try {
      const result = await this.salesV2.cancel(this.legacySaleContext(scope, input.actorId, false), input.id, { reason: input.reason, previewHash: '', idempotencyKey: '' }, {
        legacy: { operator: input.operator, reason: input.reason },
      });
      return legacyPosSaleOf(result.sale);
    } catch (error) {
      throw legacySaleError(error);
    }
  }

  /** Contexto da venda pela rota antiga: turno alheio para "só os seus" → 403 ACCESS_OWN_ONLY (contrato do FIX-F5-O0). */
  private legacySaleContext(scope: PosScope, actorId: string, ownerOnly: boolean): SaleV2ActorContext {
    const businessUnitIds = [...new Set(scope.businessUnitIds ?? (scope.businessUnitId ? [scope.businessUnitId] : []))];
    // FIX-F5-O4 (B2): `audit: null` explícito — a rota antiga grava a trilha dela (registro do caixa `pos-audit`, nas rotas).
    return { scope: { tenantId: scope.tenantId, companyId: scope.companyId, businessUnitIds }, actorId, ownerOnly, foreignShift: 'forbidden', audit: null };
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
    exactUnit?: string,
  ): Promise<PosCashRegisterRow | undefined> {
    const rows = await db.select()
      .from(posCashRegisters)
      .where(and(
        eq(posCashRegisters.tenantId, scope.tenantId),
        eq(posCashRegisters.companyId, scope.companyId),
        visibleUnitCondition(posCashRegisters.businessUnitId, scope),
        // FIX-F5-O4 (B1): só o caixa da unidade pedida (dentro do alcance acima; fora dele, nada).
        ...(exactUnit ? [eq(posCashRegisters.businessUnitId, exactUnit)] : []),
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
}

const LEGACY_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Quantidade do contrato antigo (Number) → milésimos pelo texto de máquina (até 3 casas; mais → 422, como era). */
function legacyQtyMilli(quantity: number): number {
  try {
    if (typeof quantity !== 'number' || !Number.isFinite(quantity) || quantity <= 0) throw new Error('quantidade');
    return parseQuantityMachine(String(quantity));
  } catch {
    throw new PosError('INVENTORY_QUANTITY_INVALID', 'Quantidade com mais de 3 casas decimais ou fora do formato: o estoque guarda até o milésimo (0,001). Arredonde a quantidade e tente de novo.', 422);
  }
}

/** Códigos que a rota antiga já publicou (até a L1); o resto sai como a venda v2 responde. */
function legacySaleError(error: unknown): unknown {
  if (!(error instanceof SaleV2Error)) return error;
  if (error.code === 'POS_PAYMENTS_MISMATCH') {
    // R-F5-14: o caminho antigo não grava troco; pagamento diferente do total (folga de 1 centavo) continua recusado.
    // FIX-F5-O4c (B1): a recusa leva o total do SERVIDOR, o pago e o da tela (centavos) e, quando o pago passa do total (empate
    // da tela pago só em Pix/cartão), diz o valor certo e a saída.
    // Junção O5 (pendência b): o texto do empate de peso só quando a TELA arredondou para cima (tela > servidor) e o pago não
    // passa do total da tela; dinheiro a mais (sem empate, ou acima da tela) volta ao texto do troco.
    const details = legacyPaymentDetails(error.details);
    const { paidCents, totalCents, screenTotalCents } = details;
    const weightTie = paidCents !== undefined && totalCents !== undefined && screenTotalCents !== undefined
      && paidCents > totalCents && screenTotalCents > totalCents && paidCents <= screenTotalCents;
    const message = weightTie && totalCents !== undefined
      ?`A venda é ${formatBRL(totalCents)} (arredondamento dos itens por peso). Informe parte em dinheiro ou reduza o Pix/cartão para ${formatBRL(totalCents)}.`
      : 'A soma dos pagamentos tem de bater com o total da venda (diferença de no máximo R$ 0,01, só de arredondamento). Confira os valores das formas de pagamento (no caixa antigo o troco não é lançado: informe em dinheiro só o valor da venda).';
    return Object.assign(new PosError('POS_FINANCE_ALLOCATION_MISMATCH', message, 409), { details });
  }
  return error;
}

/** FIX-F5-O4c (B1): só os números inteiros (centavos) que a conferência dos pagamentos informou. */
function legacyPaymentDetails(source: Record<string, unknown> | undefined): { paidCents?: number; totalCents?: number; screenTotalCents?: number } {
  const pick = (name: 'paidCents' | 'totalCents' | 'screenTotalCents'): Partial<Record<typeof name, number>> => {
    const value = source?.[name];
    return typeof value === 'number' && Number.isSafeInteger(value) ? { [name]: value } : {};
  };
  return { ...pick('paidCents'), ...pick('totalCents'), ...pick('screenTotalCents') };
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
    businessDate: row.businessDate,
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

function fromNumeric(value: string | number): number {
  return typeof value === 'number' ? value : Number(value);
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
