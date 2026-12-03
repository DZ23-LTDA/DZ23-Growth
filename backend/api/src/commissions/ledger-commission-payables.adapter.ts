import { FinanceLedgerError, isLedgerUuid } from '../finance/ledger/ledger.types.js';
import { DrizzleFinanceLedgerRepository } from '../finance/ledger/ledger.repository.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../finance/ledger/ledger.service.js';
import { transactionalFinanceAuditWriter } from '../finance/pos-finance-ledger.service.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../finance/setup/setup.repository.js';
import { DrizzleCommissionPayables } from './commission-payables.adapter.js';

import type { DatabaseTransaction } from '../database/index.js';
import type { FinanceLedgerRepository } from '../finance/ledger/ledger.repository.js';
import type { FinanceActor, FinanceLedgerAuditWriter } from '../finance/ledger/ledger.service.js';
import type { InstallmentRow } from '../finance/ledger/ledger.types.js';
import type { FinanceScope, FinanceSetupRepository } from '../finance/setup/setup.repository.js';
import type { CommissionPayableInput, CommissionPayableLookup, CommissionPayablesPort } from './commission-payables.adapter.js';
import type { CommissionScope } from './commission.types.js';

/**
 * F3-C2: o título a pagar do pagamento de comissão nasce no RAZÃO (antes, F2: registro `finance` em
 * workspace_records). Mesmo contrato da porta (`CommissionPayablesPort`), então as comissões não mudam:
 *
 * - `createForPayout`: título `direction: 'pagar'`, `origin: 'comissao'`, `originRef = payoutId`,
 *   categoria de sistema "Comissões", competência no fim do período, uma parcela no vencimento do
 *   pagamento, sem multa nem juros (é a empresa pagando o próprio vendedor), dono = usuário do vendedor.
 *   Devolve o id da PARCELA (vai para `commission_payouts.payable_record_id`; a migração 000900 liga
 *   `fin_installment_id` a ele). Idempotente pela chave `commission-payout:<payoutId>`.
 * - `statusOf`: lê a parcela travada (FOR UPDATE): aberta, parcial, paga ou cancelada — `'removida'`
 *   não existe mais (o razão não apaga; cancelada fica `'cancelada'`).
 * - `cancel`: só sem baixa; com baixa → 409 `INSTALLMENT_HAS_SETTLEMENTS` ("Estorne o pagamento no
 *   Financeiro antes"). O título é travado pela origem: só a comissão cancela (`via: 'comissao'`).
 * - Até a C3 copiar os títulos antigos para o razão (com o MESMO id), um id que não é parcela cai no
 *   adaptador antigo (`legacy`), para o pagamento da F2 continuar cancelável.
 *
 * Tudo na transação do pagamento, com a trilha na mesma transação. O ator é quem paga, com autoridade
 * do sistema (o título não tem centro de custo nem conta: não há escopo do perfil a conferir aqui; a
 * permissão de comissões já foi conferida pela rota).
 */
export interface LedgerCommissionPayablesDeps<Tx> {
  ledger: FinanceLedgerService<Tx>;
  repository: FinanceLedgerRepository<Tx>;
  setup: FinanceSetupRepository<Tx>;
  /** Cria os padrões do financeiro da empresa (idempotente) quando faltam. */
  provision(tx: Tx, scope: FinanceScope): Promise<void>;
  /** Títulos da F2 ainda em workspace_records (até a C3). */
  legacy?: CommissionPayablesPort<Tx>;
}

const COMMISSIONS_CATEGORY_KEY = 'comissoes';

const HAS_SETTLEMENTS_MESSAGE = 'O título deste pagamento de comissão já tem baixa. Estorne o pagamento no Financeiro antes e depois cancele.';

export class LedgerCommissionPayables<Tx = DatabaseTransaction> implements CommissionPayablesPort<Tx> {
  constructor(private readonly deps: LedgerCommissionPayablesDeps<Tx>) {}

  async createForPayout(tx: Tx, scope: CommissionScope, input: CommissionPayableInput): Promise<{ recordId: string }> {
    const categoryId = await this.commissionsCategory(tx, scope);
    const view = await this.deps.ledger.createDocument(tx, this.actor(input.actorId), scope, {
      direction: 'pagar',
      description: `Comissão de ${input.salespersonName} · ${brDate(input.periodFrom)} a ${brDate(input.periodTo)}`.slice(0, 300),
      competenceDate: input.periodTo,
      origin: 'comissao',
      originRef: input.payoutId,
      ownerId: input.ownerId,
      allocations: [{ categoryId, amountCents: input.totalCents }],
      installments: [{ dueDate: input.dueDate, amountCents: input.totalCents }],
      fineBp: 0,
      interestMonthlyBp: 0,
      notes: `Pagamento de comissão ${input.payoutId} (vendedor ${input.salespersonId}).`,
      idempotencyKey: `commission-payout:${input.payoutId}`,
    });
    return { recordId: view.installments[0]!.id };
  }

  async statusOf(tx: Tx, scope: CommissionScope, recordId: string): Promise<CommissionPayableLookup | null> {
    const installment = await this.installment(tx, scope, recordId);
    if (!installment) return this.deps.legacy && isLedgerUuid(recordId) ? this.deps.legacy.statusOf(tx, scope, recordId) : null;
    switch (installment.status) {
      case 'aberta': return 'aberta';
      case 'parcial': return 'parcial';
      case 'paga': return 'paga';
      case 'cancelada': return 'cancelada';
      default: return 'outro';
    }
  }

  async cancel(tx: Tx, scope: CommissionScope, recordId: string, input: { reason: string; actorId: string }): Promise<void> {
    const installment = await this.installment(tx, scope, recordId);
    if (!installment) {
      if (this.deps.legacy && isLedgerUuid(recordId)) await this.deps.legacy.cancel(tx, scope, recordId, input);
      return;
    }
    if (installment.paidCents > 0 || installment.status === 'paga' || installment.status === 'parcial') {
      throw new FinanceLedgerError('INSTALLMENT_HAS_SETTLEMENTS', HAS_SETTLEMENTS_MESSAGE);
    }
    try {
      await this.deps.ledger.cancelInstallments(tx, this.actor(input.actorId), scope, {
        installmentIds: [installment.id], reason: `Pagamento de comissão cancelado: ${input.reason}`.slice(0, 500),
      });
    } catch (error) {
      if (error instanceof FinanceLedgerError && error.code === 'INSTALLMENT_HAS_SETTLEMENTS') throw new FinanceLedgerError('INSTALLMENT_HAS_SETTLEMENTS', HAS_SETTLEMENTS_MESSAGE);
      throw error;
    }
  }

  private async installment(tx: Tx, scope: CommissionScope, recordId: string): Promise<InstallmentRow | null> {
    if (!isLedgerUuid(recordId)) return null;
    const [row] = await this.deps.repository.lockInstallments(tx, scope, [recordId]);
    return row ?? null;
  }

  private async commissionsCategory(tx: Tx, scope: FinanceScope): Promise<string> {
    try {
      return (await this.deps.setup.categoryBySystemKey(tx, scope, COMMISSIONS_CATEGORY_KEY)).id;
    } catch (error) {
      if (!(error && typeof error === 'object' && (error as { code?: unknown }).code === 'FINANCE_SYSTEM_CATEGORY_MISSING')) throw error;
      await this.deps.provision(tx, scope);
      return (await this.deps.setup.categoryBySystemKey(tx, scope, COMMISSIONS_CATEGORY_KEY)).id;
    }
  }

  private actor(actorId: string): FinanceActor {
    return { actorId, access: 'system', via: 'comissao' };
  }
}

function brDate(value: string): string {
  const [year, month, day] = value.split('-');
  return `${day}/${month}/${year}`;
}

/**
 * Porta de comissões no Postgres (junção do app.ts): razão + adaptador antigo para os títulos da F2.
 * `audit` = trilha na transação (sem ele, a trilha transacional sem requisição).
 */
export function postgresLedgerCommissionPayables(options: { audit?: FinanceLedgerAuditWriter<DatabaseTransaction> } = {}): LedgerCommissionPayables<DatabaseTransaction> {
  return new LedgerCommissionPayables<DatabaseTransaction>({
    ledger: new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: options.audit ?? transactionalFinanceAuditWriter() })),
    repository: new DrizzleFinanceLedgerRepository(),
    setup: new DrizzleFinanceSetupRepository(),
    provision: (tx, scope) => provisionFinanceDefaults(tx, scope),
    legacy: new DrizzleCommissionPayables(),
  });
}
