import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';

import { deterministicUuid } from '../../../shared/src/deterministic-id.js';
import { businessToday } from '../../../shared/src/finance.js';
import { businessTimeZoneOf } from '../companies/business-time-zone.js';
import { allocateProportionally, toCents } from '../../../shared/src/money.js';
import { competenceOf, linesFromLedgerEntries } from '../accounting-events/index.js';
import { AuditTrailService } from '../audit-trail/audit-trail.service.js';
import { auditTrail } from '../audit-trail/audit-trail.schema.js';
import { PosError } from '../pos/pos.errors.js';
import { DrizzleFinanceLedgerRepository } from './ledger/ledger.repository.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from './ledger/ledger.service.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from './setup/setup.repository.js';
import { SALE_TAX_CATEGORIES } from './setup/system-categories.js';

import type { FastifyRequest } from 'fastify';
import type { FinancePaymentMethod } from '../../../shared/src/finance.js';
import type { AuditTrailInsertRow, AuditTrailRepository } from '../audit-trail/audit-trail.repository.js';
import type { DatabaseClient, DatabaseTransaction } from '../database/connection/client.js';
import type { PosPaymentMethod, PosSalePayment, PosScope } from '../pos/pos.types.js';
import type { FinanceLedgerRepository } from './ledger/ledger.repository.js';
import type { FinanceActor, FinanceLedgerAuditWriter } from './ledger/ledger.service.js';
import type { NewAllocation, NewLedgerEntry } from './ledger/ledger.types.js';
import type { SaleTaxesOnTop } from '../sales/sale-price.port.js';
import type { FinanceScope, FinanceSetupRepository } from './setup/setup.repository.js';

/**
 * F3-C2: efeito financeiro da venda do PDV no RAZÃO (antes, F2: um registro `finance` em
 * workspace_records por forma de pagamento).
 *
 * - Um título a receber `origin: 'pdv'` por forma de pagamento (`originRef = <venda>:<índice>`), uma
 *   parcela com vencimento no dia (Brasília), categoria de sistema "Vendas de produtos", dono = quem
 *   vendeu, ligado à pessoa do cadastro (`parties`) quando o cliente existe.
 * - Dinheiro, Pix, cartões, vale, voucher e link nascem PAGOS: baixa `source: 'pdv'` no mesmo dia, na
 *   conta do caixa do PDV — `fin_settings.pos_cash_account_id` para dinheiro e `pos_card_account_id`
 *   para o resto; sem configuração (o padrão da B1), a conta padrão da empresa. Fiado e crediário ficam
 *   em aberto (o Financeiro dá a baixa quando o cliente pagar).
 * - A chave de efeito do PDV continua sendo a idempotência: com ela já gravada em
 *   `pos_finance_ledger_entries`, nada acontece; as chaves do título e da baixa saem dela por HKDF.
 *   `pos_finance_ledger_entries` guarda o vínculo com a parcela (`fin_installment_id`, migração 000900).
 * - Estorno do PDV (`pos_reversal`): estorna toda baixa ativa da parcela (a do PDV e a que o Financeiro
 *   tenha dado depois no fiado) e cancela a parcela — caixa e competência da venda voltam a zero. Venda
 *   anterior à C2: a C3 copiou o título antigo para o razão com o MESMO id e ligou a linha à parcela, então
 *   o estorno segue o mesmo caminho; linha que não migrou só registra a volta (está no relatório).
 * - Tudo na transação da venda (`db`), com a trilha na mesma transação (FinanceLedgerService). O ator
 *   é quem vendeu, com autoridade do sistema e `via: 'pdv'`: a conta do caixa é a configurada pela
 *   empresa, não uma escolha do operador.
 */

type ScopedDatabaseClient = DatabaseClient | DatabaseTransaction;

type FinanceEffectInput<Tx> = PosScope & {
  db: Tx;
  saleId: string;
  effectKey: string;
  payments: PosSalePayment[];
  total: number;
  actorId: string;
  clientId?: string | undefined;
  /** R27: tributo dentro do preço que o cliente pagou. Sem ele, tudo entra em vendas (e `splitSaleTaxes` acerta depois). */
  taxes?: SaleTaxesOnTop | null;
};

export type PosFinanceEntryStatus = 'paid' | 'receivable' | 'reversed';

/** Linha de `pos_finance_ledger_entries` (efeito do PDV). */
export interface PosFinanceEntry {
  id: string;
  saleId: string;
  originalEntryId: string | null;
  workspaceRecordId: string | null;
  finInstallmentId: string | null;
  movementType: 'pos_sale' | 'pos_reversal';
  paymentIndex: number;
  paymentMethod: string;
  /** Em reais, como a coluna `numeric(12,2)` da F2 (negativo no estorno). */
  amount: number;
  status: PosFinanceEntryStatus;
  effectKey: string;
  createdBy: string;
}

/** O que o PDV grava e lê fora do razão (tabelas do PDV e da F2). */
export interface PosFinanceStore<Tx> {
  effectExists(tx: Tx, scope: FinanceScope, effectKey: string): Promise<boolean>;
  /** Pessoa do cadastro (`parties`) pelo id do cliente do PDV; sem cliente/inexistente → rótulo sem vínculo. */
  resolveCustomer(tx: Tx, scope: FinanceScope, clientId: string | undefined): Promise<{ name: string; partyId?: string }>;
  insertEntry(tx: Tx, scope: FinanceScope, entry: PosFinanceEntry, at: Date): Promise<void>;
  /** Linhas `pos_sale` da venda com a chave de efeito original, travadas (FOR UPDATE), na ordem dos pagamentos. */
  lockSaleEntries(tx: Tx, scope: FinanceScope, saleId: string, effectKey: string): Promise<PosFinanceEntry[]>;
  markReversed(tx: Tx, scope: FinanceScope, entryId: string): Promise<void>;
}

export interface PosFinanceDeps<Tx> {
  ledger: FinanceLedgerService<Tx>;
  repository: FinanceLedgerRepository<Tx>;
  setup: FinanceSetupRepository<Tx>;
  store: PosFinanceStore<Tx>;
  /** Cria os padrões do financeiro da empresa (idempotente) quando faltam. */
  provision(tx: Tx, scope: FinanceScope): Promise<void>;
  now?: () => Date;
}

const RECEIVABLE_METHODS: ReadonlySet<PosPaymentMethod> = new Set(['fiado', 'crediario']);

/** Forma do PDV → forma de pagamento do financeiro (as 22 da F3). */
const FINANCE_METHOD: Readonly<Record<PosPaymentMethod, FinancePaymentMethod>> = Object.freeze({
  dinheiro: 'dinheiro',
  pix: 'pix',
  debito: 'cartao_debito',
  credito: 'cartao_credito',
  vale: 'vale_alimentacao',
  voucher: 'vale_presente',
  fiado: 'credito_loja',
  crediario: 'credito_loja',
  link: 'link_cartao',
});

const ID_INFO = {
  document: 'dz23:f3:pos-finance-document:v1',
  entry: 'dz23:f3:pos-finance-entry:v1',
  reversal: 'dz23:f3:pos-finance-reversal:v1',
  split: 'dz23:r27:pos-finance-split:v1',
} as const;

const SALES_CATEGORY_KEY = 'vendas_produtos';

type Allocation = { categoryId: string; amountCents: number };

export class PosFinanceLedgerService<Tx = ScopedDatabaseClient> {
  private readonly deps: PosFinanceDeps<Tx>;

  constructor(deps?: PosFinanceDeps<Tx>) {
    // Sem dependências (PosRepository da F2): o razão no Postgres, na transação da venda.
    this.deps = deps ?? (postgresPosFinanceDeps() as unknown as PosFinanceDeps<Tx>);
  }

  async recordSale(input: FinanceEffectInput<Tx>): Promise<void> {
    const tx = input.db;
    const scope = { tenantId: input.tenantId, companyId: input.companyId };
    if (await this.deps.store.effectExists(tx, scope, input.effectKey)) return;
    assertAllocation(input.payments, input.total);
    const now = this.now();
    // F3-FUSO: o dia da venda do PDV (competência, vencimento e baixa) é o dia da empresa.
    const today = businessToday(now, await businessTimeZoneOf(this.deps.setup, tx, scope));
    const customer = await this.deps.store.resolveCustomer(tx, scope, input.clientId);
    const targets = await this.targets(tx, scope);
    const actor = this.actor(input.actorId);
    const allocations = await this.allocations(tx, scope, targets.salesCategoryId, input.payments.map((payment) => toCents(payment.amount)), input.taxes ?? null);

    for (const [paymentIndex, payment] of input.payments.entries()) {
      const amountCents = toCents(payment.amount);
      const receivable = RECEIVABLE_METHODS.has(payment.method);
      const method = FINANCE_METHOD[payment.method] ?? 'outro';
      const accountId = payment.method === 'dinheiro' ? targets.cashAccountId : targets.cardAccountId;
      const originRef = `${input.saleId}:${paymentIndex}`;
      const view = await this.deps.ledger.createDocument(tx, actor, scope, {
        direction: 'receber',
        ...(customer.partyId ? { partyId: customer.partyId } : {}),
        description: `Venda PDV ${input.saleId.slice(0, 8)} · ${payment.method} · ${customer.name}`.slice(0, 300),
        competenceDate: today,
        origin: 'pdv',
        originRef,
        ownerId: input.actorId,
        allocations: allocations[paymentIndex]!,
        installments: [{ dueDate: today, amountCents }],
        paymentMethod: method,
        ...(receivable ? {} : { expectedBankAccountId: accountId }),
        ...(payment.installments && payment.installments > 1 ? { notes: `${payment.method} em ${payment.installments}x no PDV` } : {}),
        idempotencyKey: `pdv:${deterministicUuid(ID_INFO.document, [scope.tenantId, scope.companyId, input.effectKey, String(paymentIndex)])}`,
      });
      const installment = view.installments[0]!;
      if (!receivable) {
        await this.deps.ledger.settle(tx, actor, scope, {
          installmentId: installment.id, paidOn: today, bankAccountId: accountId, method, principalCents: amountCents,
          fineCents: 0, interestCents: 0, discountCents: 0, source: 'pdv', sourceRef: originRef, idempotencyKey: `pdv-baixa:${installment.id}`,
        });
      }
      await this.deps.store.insertEntry(tx, scope, {
        id: deterministicUuid(ID_INFO.entry, [scope.tenantId, scope.companyId, input.effectKey, String(paymentIndex)]),
        saleId: input.saleId, originalEntryId: null, workspaceRecordId: null, finInstallmentId: installment.id, movementType: 'pos_sale',
        paymentIndex, paymentMethod: payment.method, amount: payment.amount, status: receivable ? 'receivable' : 'paid', effectKey: input.effectKey,
        createdBy: input.actorId,
      }, now);
    }
  }

  async reverseSale(input: FinanceEffectInput<Tx> & { originalEffectKey: string; reason: string }): Promise<void> {
    const tx = input.db;
    const scope = { tenantId: input.tenantId, companyId: input.companyId };
    if (await this.deps.store.effectExists(tx, scope, input.effectKey)) return;
    const originals = await this.deps.store.lockSaleEntries(tx, scope, input.saleId, input.originalEffectKey);
    if (originals.length === 0) return;
    const now = this.now();
    const actor = this.actor(input.actorId);
    const reason = `Venda do PDV cancelada: ${input.reason}`.slice(0, 500);

    for (const original of originals) {
      // F3-C3: a linha antiga ganhou a parcela migrada (mesmo id do título antigo); linha que não migrou
      // (sem parcela) só registra a volta — o título antigo está no relatório do que não migrou.
      if (original.finInstallmentId) {
        await this.reverseInstallment(tx, actor, scope, original.finInstallmentId, reason);
      }
      await this.deps.store.markReversed(tx, scope, original.id);
      await this.deps.store.insertEntry(tx, scope, {
        id: deterministicUuid(ID_INFO.reversal, [scope.tenantId, scope.companyId, input.effectKey, original.id]),
        saleId: input.saleId, originalEntryId: original.id, workspaceRecordId: null, finInstallmentId: original.finInstallmentId, movementType: 'pos_reversal',
        paymentIndex: original.paymentIndex, paymentMethod: original.paymentMethod, amount: -original.amount, status: 'reversed', effectKey: input.effectKey,
        createdBy: input.actorId,
      }, now);
    }
  }

  /**
   * R27: a conta do preço ficou pronta depois da venda (demorou, caiu ou veio de aparelho sem internet): tira o tributo de vendas nos títulos desta
   * venda, por competência e no que já foi recebido, no dia de cada um. Valor, vencimento e baixa não mudam. Repetir não faz nada; venda estornada
   * ou título que já mudou de mãos (renegociado, cancelado) fica como está.
   */
  async splitSaleTaxes(input: PosScope & { db: Tx; saleId: string; effectKey: string; actorId: string; taxes: SaleTaxesOnTop }): Promise<void> {
    const tx = input.db;
    const scope = { tenantId: input.tenantId, companyId: input.companyId };
    const entries = await this.deps.store.lockSaleEntries(tx, scope, input.saleId, input.effectKey);
    if (entries.length === 0) return;
    const sales = await this.deps.setup.categoryBySystemKey(tx, scope, SALES_CATEGORY_KEY);
    const wanted = await this.allocations(tx, scope, sales.id, entries.map((entry) => toCents(entry.amount)), input.taxes);
    for (const [index, entry] of entries.entries()) {
      if (entry.status === 'reversed' || !entry.finInstallmentId) continue;
      await this.splitTitle(tx, scope, entry.finInstallmentId, sales.id, wanted[index]!, input.actorId);
    }
  }

  private async splitTitle(tx: Tx, scope: FinanceScope, installmentId: string, salesCategoryId: string, wanted: Allocation[], actorId: string): Promise<void> {
    const { repository, ledger } = this.deps;
    const [installment] = await repository.lockInstallments(tx, scope, [installmentId]);
    if (!installment || installment.status === 'cancelada' || installment.status === 'renegociada') return;
    await repository.lockDocuments(tx, scope, [installment.documentId]);
    const aggregate = await repository.findDocument(tx, scope, installment.documentId);
    const only = aggregate?.allocations.length === 1 ? aggregate.allocations[0]! : null;
    // Só o título que ainda está inteiro em vendas: já separado, ou reclassificado por uma pessoa, não muda.
    if (!aggregate || aggregate.document.status !== 'ativo' || only?.categoryId !== salesCategoryId || wanted.length < 2) return;
    const { document } = aggregate;
    const allocations: NewAllocation[] = wanted.map((row, index) => ({ line: index + 1, ...row, costCenterId: only.costCenterId }));
    const reversed = new Set(aggregate.settlements.map((row) => row.reversalOf));
    const paid = aggregate.settlements.filter((row) => row.kind === 'baixa' && !reversed.has(row.id));
    const rows: NewLedgerEntry[] = [];
    const move = (parts: readonly number[], amountCents: number, base: Pick<NewLedgerEntry, 'basis' | 'entryDate' | 'bankAccountId' | 'installmentId' | 'settlementId' | 'sourceKind'>) => {
      for (const [index, row] of allocations.entries()) {
        const delta = parts[index]! - (row.categoryId === salesCategoryId ? amountCents : 0);
        if (delta === 0) continue;
        rows.push({ ...base, id: deterministicUuid(ID_INFO.split, [scope.tenantId, scope.companyId, document.id, base.settlementId ?? base.basis, String(index)]),
          amountCents: delta, categoryId: row.categoryId, costCenterId: row.costCenterId, partyId: document.partyId, documentId: document.id, transferId: null, reversalOf: null,
          description: `Tributo separado do preço: ${document.description}`.slice(0, 300), createdBy: actorId });
      }
    };
    const weights = allocations.map((row) => row.amountCents);
    move(weights, document.totalCents, { basis: 'competencia', entryDate: document.competenceDate, bankAccountId: null, installmentId: null, settlementId: null, sourceKind: 'documento' });
    // Cada baixa fica com a sua parte, e a soma delas é a parte do que já entrou (a mesma conta da próxima baixa).
    let before = weights.map(() => 0);
    let total = 0;
    for (const settlement of paid) {
      total += settlement.principalCents;
      const upTo = allocateProportionally(total, weights);
      move(upTo.map((value, index) => value - before[index]!), settlement.principalCents, { basis: 'caixa', entryDate: settlement.paidOn, bankAccountId: settlement.bankAccountId,
        installmentId: settlement.installmentId, settlementId: settlement.id, sourceKind: 'baixa_principal' });
      before = upTo;
    }
    await repository.updateDocument(tx, scope, document.id, { allocations, updatedBy: actorId });
    await repository.insertEntries(tx, scope, rows);
    await ledger.recordAccountingEvent(tx, scope, {
      type: 'finance.document.amended', occurredOn: document.competenceDate, competence: competenceOf(document.competenceDate),
      source: { domain: 'finance', entity: 'fin_documents', entityId: document.id, eventId: `${document.id}:tributo-separado` }, direction: document.direction,
      lines: linesFromLedgerEntries(rows, document.direction), refs: { documentId: document.id, partyId: document.partyId, origin: document.origin },
      actor: this.actor(actorId), auditAction: 'finance.document.update',
    });
  }

  /** O rateio de cada pagamento: o tributo da venda dividido pelas formas na proporção do valor, e o resto em vendas. */
  private async allocations(tx: Tx, scope: FinanceScope, salesCategoryId: string, amounts: readonly number[], taxes: SaleTaxesOnTop | null): Promise<Allocation[][]> {
    const rows: Allocation[][] = amounts.map((amountCents) => [{ categoryId: salesCategoryId, amountCents }]);
    if (!taxes) return rows;
    const { collected, paid, otherCollected, otherPaid } = SALE_TAX_CATEGORIES;
    for (const [key, paidKey, cents] of [[collected.key, paid.key, taxes.cbsCents + taxes.ibsCents], [otherCollected.key, otherPaid.key, taxes.otherOnTopCents]] as const) {
      if (cents === 0) continue;
      const category = await this.deps.setup.ensureSystemCategory(tx, scope, key);
      // A categoria da guia nasce junto: sem ela o recolhimento cairia numa despesa.
      await this.deps.setup.ensureSystemCategory(tx, scope, paidKey);
      for (const [index, share] of allocateProportionally(cents, amounts).entries()) {
        if (share === 0) continue;
        rows[index]![0]!.amountCents -= share;
        rows[index]!.push({ categoryId: category.id, amountCents: share });
      }
    }
    return rows.map((list) => list.filter((row) => row.amountCents > 0));
  }

  /** Estorna as baixas ativas da parcela (mais nova primeiro) e cancela a parcela. */
  private async reverseInstallment(tx: Tx, actor: FinanceActor, scope: FinanceScope, installmentId: string, reason: string): Promise<void> {
    const [installment] = await this.deps.repository.lockInstallments(tx, scope, [installmentId]);
    if (!installment) return;
    const aggregate = await this.deps.repository.findDocument(tx, scope, installment.documentId);
    const settlements = (aggregate?.settlements ?? []).filter((row) => row.installmentId === installment.id);
    const reversed = new Set(settlements.map((row) => row.reversalOf).filter((id): id is string => id !== null));
    const active = settlements.filter((row) => row.kind === 'baixa' && !reversed.has(row.id)).reverse();
    for (const settlement of active) {
      await this.deps.ledger.reverseSettlement(tx, actor, scope, { settlementId: settlement.id, reason, idempotencyKey: `pdv-estorno:${settlement.id}` });
    }
    if (installment.status !== 'cancelada') {
      await this.deps.ledger.cancelInstallments(tx, actor, scope, { installmentIds: [installment.id], reason });
    }
  }

  /** Conta do dinheiro, conta dos outros meios e categoria de vendas (cria os padrões se faltarem). */
  private async targets(tx: Tx, scope: FinanceScope): Promise<{ cashAccountId: string; cardAccountId: string; salesCategoryId: string }> {
    let accounts = await this.deps.setup.listBankAccounts(tx, scope);
    let fallback = accounts.find((account) => account.isDefault);
    if (!fallback) {
      await this.deps.provision(tx, scope);
      accounts = await this.deps.setup.listBankAccounts(tx, scope);
      fallback = accounts.find((account) => account.isDefault);
    }
    if (!fallback) throw new PosError('POS_FINANCE_ACCOUNT_MISSING', 'A empresa não tem conta padrão no financeiro. Cadastre uma conta em Financeiro > Contas.', 409);
    const settings = await this.deps.setup.getSettings(tx, scope);
    const category = await this.deps.setup.categoryBySystemKey(tx, scope, SALES_CATEGORY_KEY);
    return {
      cashAccountId: settings.posCashAccountId ?? fallback.id,
      cardAccountId: settings.posCardAccountId ?? fallback.id,
      salesCategoryId: category.id,
    };
  }

  private actor(actorId: string): FinanceActor {
    return { actorId, access: 'system', via: 'pdv' };
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }
}

function assertAllocation(payments: PosSalePayment[], total: number): void {
  const allocated = payments.reduce((sum, payment) => sum + payment.amount, 0);
  // FIX-F5-O3 (B7): a regra publicada não muda (tolerância de até R$ 0,01, só de arredondamento do caminho antigo em reais);
  // a mensagem passa a dizer a regra como ela é, em vez de "igual".
  if (Math.abs(allocated - total) > 0.01) {
    // R-F5-14: o caminho antigo não grava troco; pagamento acima do total continua recusado (o troco é da venda v2, D3).
    throw new PosError('POS_FINANCE_ALLOCATION_MISMATCH',
      'A soma dos pagamentos tem de bater com o total da venda (diferença de no máximo R$ 0,01, só de arredondamento). Confira os valores das formas de pagamento (no caixa antigo o troco não é lançado: informe em dinheiro só o valor da venda).', 409);
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

/** Efeitos do PDV no Postgres (RLS da empresa na transação da venda). */
export class PostgresPosFinanceStore implements PosFinanceStore<ScopedDatabaseClient> {
  async effectExists(db: ScopedDatabaseClient, scope: FinanceScope, effectKey: string): Promise<boolean> {
    const result = await db.execute(sql`
      SELECT 1 FROM pos_finance_ledger_entries
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND effect_key = ${effectKey}
      LIMIT 1
    `);
    return result.rows.length > 0;
  }

  /**
   * F2-F1: o nome do cliente vem do cadastro de pessoas (`parties`, B1); os contatos antigos foram
   * copiados com o MESMO id, então o `clientId` do PDV continua valendo. Sem cliente: "Consumidor
   * final"; id que não é pessoa desta empresa: "Cliente não localizado" (sem vínculo).
   */
  async resolveCustomer(db: ScopedDatabaseClient, scope: FinanceScope, clientId: string | undefined): Promise<{ name: string; partyId?: string }> {
    if (!clientId) return { name: 'Consumidor final' };
    if (!UUID_PATTERN.test(clientId)) return { name: 'Cliente não localizado' };
    const result = await db.execute(sql`
      SELECT id::text AS party_id, name AS customer_name
      FROM public.parties
      WHERE tenant_id = ${scope.tenantId}
        AND company_id = ${scope.companyId}
        AND id = ${clientId}::uuid
        AND deleted_at IS NULL
        -- F3-FIX7b (7): titular anonimizado (LGPD) não vira cliente do lançamento novo ("Cliente não localizado").
        AND anonymized_at IS NULL
      LIMIT 1
    `);
    const row = result.rows[0];
    const name = row?.customer_name;
    if (typeof name !== 'string' || !name.trim()) return { name: 'Cliente não localizado' };
    const partyId = row?.party_id;
    return typeof partyId === 'string' ? { name: name.trim(), partyId } : { name: name.trim() };
  }

  async insertEntry(db: ScopedDatabaseClient, scope: FinanceScope, entry: PosFinanceEntry, at: Date): Promise<void> {
    // F5-L1 (ADR-0008 §2.5 (5)): grava só a coluna em centavos; a antiga em reais é só leitura (o gatilho a calcula).
    await db.execute(sql`
      INSERT INTO pos_finance_ledger_entries (
        id, tenant_id, company_id, sale_id, original_entry_id, workspace_record_id, fin_installment_id, movement_type,
        payment_index, payment_method, amount_cents, status, effect_key, created_by, created_at
      ) VALUES (
        ${entry.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${entry.saleId}::uuid, ${entry.originalEntryId}::uuid,
        ${entry.workspaceRecordId}::uuid, ${entry.finInstallmentId}::uuid, ${entry.movementType},
        ${entry.paymentIndex}, ${entry.paymentMethod}, ${toCents(entry.amount)}, ${entry.status}, ${entry.effectKey}, ${entry.createdBy}, ${at}
      )
    `);
  }

  async lockSaleEntries(db: ScopedDatabaseClient, scope: FinanceScope, saleId: string, effectKey: string): Promise<PosFinanceEntry[]> {
    const result = await db.execute(sql`
      SELECT id::text AS id, sale_id::text AS sale_id, workspace_record_id::text AS workspace_record_id,
             fin_installment_id::text AS fin_installment_id, payment_index, payment_method, amount::text AS amount, status, effect_key, created_by
      FROM pos_finance_ledger_entries
      WHERE tenant_id = ${scope.tenantId}
        AND company_id = ${scope.companyId}
        AND sale_id = ${saleId}::uuid
        AND effect_key = ${effectKey}
        AND movement_type = 'pos_sale'
      ORDER BY payment_index
      FOR UPDATE
    `);
    return result.rows.map((row) => ({
      id: String(row.id),
      saleId: String(row.sale_id),
      originalEntryId: null,
      workspaceRecordId: typeof row.workspace_record_id === 'string' ? row.workspace_record_id : null,
      finInstallmentId: typeof row.fin_installment_id === 'string' ? row.fin_installment_id : null,
      movementType: 'pos_sale' as const,
      paymentIndex: Number(row.payment_index),
      paymentMethod: String(row.payment_method),
      amount: Number(row.amount),
      status: String(row.status) as PosFinanceEntryStatus,
      effectKey: String(row.effect_key),
      createdBy: typeof row.created_by === 'string' ? row.created_by : '',
    }));
  }

  async markReversed(db: ScopedDatabaseClient, scope: FinanceScope, entryId: string): Promise<void> {
    await db.execute(sql`
      UPDATE pos_finance_ledger_entries
      SET status = 'reversed'
      WHERE id = ${entryId}::uuid
        AND tenant_id = ${scope.tenantId}
        AND company_id = ${scope.companyId}
    `);
  }
}

/**
 * Trilha do financeiro gravada na transação da mudança, sem requisição HTTP (efeitos do PDV e da
 * comissão rodam dentro de portas que não recebem a requisição). O evento traz o escopo e o ator; a
 * requisição sintética não tem IP (nada a cifrar), então o sal é aleatório por processo.
 */
export function transactionalFinanceAuditWriter(): FinanceLedgerAuditWriter<DatabaseTransaction> {
  const service = new AuditTrailService({ repository: new TransactionOnlyAuditRepository(), ipSalt: randomBytes(32).toString('hex'), nodeEnv: 'production' });
  const request = { id: '', ip: '', headers: {}, authenticated: false } as unknown as FastifyRequest;
  return (event, tx, actor) => service.recordInTransaction(request, { ...event, actorId: actor.actorId, actorKind: 'user' }, tx);
}

/** Repositório da trilha que só grava na transação de quem chama (nunca abre outra). */
class TransactionOnlyAuditRepository implements AuditTrailRepository {
  async insert(): Promise<void> {
    throw new Error('AUDIT_TRANSACTION_REQUIRED');
  }

  async insertInTransaction(transaction: DatabaseTransaction, row: AuditTrailInsertRow): Promise<void> {
    await transaction.insert(auditTrail).values({
      tenantId: row.tenantId, companyId: row.companyId, actorId: row.actorId, actorKind: row.actorKind, action: row.action, resource: row.resource,
      recordId: row.recordId, summary: row.summary, changes: row.changes, requestId: row.requestId, ipHash: row.ipHash,
    }).execute();
  }

  async listByRecord(): Promise<[]> {
    return [];
  }
}

/** Dependências no Postgres: razão (B2/B3), cadastros (B1) e efeitos do PDV, tudo na transação da venda. */
export function postgresPosFinanceDeps(options: { audit?: FinanceLedgerAuditWriter<DatabaseTransaction>; now?: () => Date } = {}): PosFinanceDeps<DatabaseTransaction> {
  return {
    ledger: new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: options.audit ?? transactionalFinanceAuditWriter(), ...(options.now ? { now: options.now } : {}) })),
    repository: new DrizzleFinanceLedgerRepository(),
    setup: new DrizzleFinanceSetupRepository(),
    store: new PostgresPosFinanceStore(),
    provision: (tx, scope) => provisionFinanceDefaults(tx, scope),
    ...(options.now ? { now: options.now } : {}),
  };
}

/* ------------------------------------------------------------------------------------------------
 * Memória (testes)
 * ---------------------------------------------------------------------------------------------- */

type StoredEntry = PosFinanceEntry & { scopeKey: string };

/** Efeitos do PDV em memória: o teste registra as pessoas e as linhas antigas (F2). */
export class InMemoryPosFinanceStore implements PosFinanceStore<unknown> {
  private readonly rows: StoredEntry[] = [];
  private readonly parties = new Map<string, string>();

  addParty(scope: FinanceScope, partyId: string, name: string): void {
    this.parties.set(`${keyOf(scope)}\u0000${partyId.toLowerCase()}`, name);
  }

  /** Linha da F2 que não migrou na C3 (título antigo em workspace_records, sem parcela no razão). */
  addLegacyEntry(scope: FinanceScope, input: { saleId: string; effectKey: string; paymentIndex: number; paymentMethod: string; amount: number;
    status: PosFinanceEntryStatus; workspaceRecordId: string }): void {
    this.rows.push({ ...input, id: deterministicUuid(ID_INFO.entry, [scope.tenantId, scope.companyId, input.effectKey, String(input.paymentIndex)]),
      originalEntryId: null, finInstallmentId: null, movementType: 'pos_sale', createdBy: 'f2', scopeKey: keyOf(scope) });
  }

  entries(scope: FinanceScope): PosFinanceEntry[] {
    return this.rows.filter((row) => row.scopeKey === keyOf(scope)).map(({ scopeKey: _scopeKey, ...row }) => ({ ...row }));
  }

  async effectExists(_tx: unknown, scope: FinanceScope, effectKey: string): Promise<boolean> {
    return this.rows.some((row) => row.scopeKey === keyOf(scope) && row.effectKey === effectKey);
  }

  async resolveCustomer(_tx: unknown, scope: FinanceScope, clientId: string | undefined): Promise<{ name: string; partyId?: string }> {
    if (!clientId) return { name: 'Consumidor final' };
    const name = this.parties.get(`${keyOf(scope)}\u0000${clientId.toLowerCase()}`);
    return name ? { name, partyId: clientId.toLowerCase() } : { name: 'Cliente não localizado' };
  }

  async insertEntry(_tx: unknown, scope: FinanceScope, entry: PosFinanceEntry): Promise<void> {
    const scopeKey = keyOf(scope);
    if (this.rows.some((row) => row.scopeKey === scopeKey && (row.id === entry.id || (row.effectKey === entry.effectKey && row.paymentIndex === entry.paymentIndex)))) {
      throw new Error('uq_pos_finance_ledger_effect_payment');
    }
    this.rows.push({ ...entry, scopeKey });
  }

  async lockSaleEntries(_tx: unknown, scope: FinanceScope, saleId: string, effectKey: string): Promise<PosFinanceEntry[]> {
    return this.entries(scope).filter((row) => row.saleId === saleId && row.effectKey === effectKey && row.movementType === 'pos_sale')
      .sort((left, right) => left.paymentIndex - right.paymentIndex);
  }

  async markReversed(_tx: unknown, scope: FinanceScope, entryId: string): Promise<void> {
    const row = this.rows.find((candidate) => candidate.scopeKey === keyOf(scope) && candidate.id === entryId);
    if (row) row.status = 'reversed';
  }
}

function keyOf(scope: FinanceScope): string {
  return `${scope.tenantId}\u0000${scope.companyId}`;
}
