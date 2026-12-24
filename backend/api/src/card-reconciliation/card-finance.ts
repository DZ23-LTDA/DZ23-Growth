import { assertCanPrepare, isDatabaseReadOnly } from '../database/read-only.js';
import { DrizzleFinanceLedgerRepository } from '../finance/ledger/ledger.repository.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../finance/ledger/ledger.service.js';
import { transactionalFinanceAuditWriter } from '../finance/pos-finance-ledger.service.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../finance/setup/setup.repository.js';
import { CardReconError } from './card-reconciliation.types.js';

import type { DatabaseTransaction } from '../database/index.js';
import type { FinanceActor } from '../finance/ledger/ledger.service.js';
import type { FinanceScope } from '../finance/setup/setup.repository.js';

/**
 * F5-D5: o que a conciliação de cartões faz no financeiro da F3 — SÓ pela porta pública do razão (`FinanceLedgerService`),
 * na transação de quem chama.
 *
 * Como o PDV lança o cartão (F3-C2, `pos-finance-ledger.service.ts`, que esta tarefa NÃO altera): o título a receber da
 * venda (origem `pdv`) nasce PAGO no dia da venda, na conta de cartões do PDV (`fin_settings.pos_card_account_id`, ou a
 * conta padrão). Esse dinheiro é o RECEBÍVEL DO ADQUIRENTE parado na conta de cartões. A liquidação casada baixa esse
 * recebível da conta de cartões, sem tocar no título da venda (nunca uma segunda baixa do mesmo dinheiro):
 *   1. a TAXA (registrado no PDV − líquido pago = MDR + antecipação, mais o centavo da rota antiga se houver) vira um título
 *      A PAGAR na categoria de sistema `tarifas` (despesas financeiras), origem `pdv`, referência única
 *      `cartao-taxa:<casamento>`, baixado no dia do pagamento NA CONTA DE CARTÕES — a regra da tarifa da F3 (F3-TARIFA);
 *   2. o LÍQUIDO vai da conta de cartões para a conta em que o adquirente deposita (a do arquivo) por TRANSFERÊNCIA entre
 *      contas no dia do pagamento; mesma conta (ou nenhuma informada): sem transferência.
 * Depois das duas, a parte daquela parcela na conta de cartões volta a zero (registrado − taxa − líquido = 0). Chaves
 * determinísticas pelo id do casamento: repetir não duplica (o razão devolve o que já existe).
 * Desfazer: estorna a baixa da taxa, cancela a parcela da taxa e estorna a transferência. Baixa da taxa já ligada ao extrato
 * na conciliação bancária → 409 (desfaça a conciliação bancária antes).
 */
export const CARD_FEE_CATEGORY_KEY = 'tarifas';
const FEE_METHOD = 'debito_automatico' as const;

export type CardEffectsInput = {
  matchId: string;
  description: string;
  paidOn: string;
  expenseCents: number;
  netCents: number;
  cardAccountId: string;
  bankAccountId: string;
  actorId: string;
};
export type CardEffects = { feeDocumentId: string | null; feeSettlementId: string | null; transferId: string | null };

export interface CardFinancePort<Tx> {
  /** Conta de cartões do PDV (a mesma em que o PDV baixa o cartão: configurada ou a padrão; cria os padrões se faltarem). */
  cardAccountId(tx: Tx, scope: FinanceScope): Promise<string>;
  /** Conta ativa desta empresa? */
  bankAccountUsable(tx: Tx, scope: FinanceScope, id: string): Promise<boolean>;
  apply(tx: Tx, scope: FinanceScope, input: CardEffectsInput): Promise<CardEffects>;
  reverse(tx: Tx, scope: FinanceScope, input: CardEffects & { matchId: string; reason: string; actorId: string }): Promise<void>;
}

const actorOf = (actorId: string): FinanceActor => ({ actorId, access: 'system', via: 'pdv' });

export function postgresCardFinance(): CardFinancePort<DatabaseTransaction> {
  const setup = new DrizzleFinanceSetupRepository();
  const ledgerRepository = new DrizzleFinanceLedgerRepository();
  const ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: transactionalFinanceAuditWriter() }));
  return ledgerCardFinance({ ledger, ledgerRepository, setup, provision: (tx, scope) => provisionFinanceDefaults(tx, scope) });
}

type LedgerDeps<Tx> = {
  ledger: FinanceLedgerService<Tx>;
  ledgerRepository: { findDocument(tx: Tx, scope: FinanceScope, id: string): Promise<{ installments: Array<{ id: string }> } | null> };
  setup: {
    listBankAccounts(tx: Tx, scope: FinanceScope): Promise<Array<{ id: string; isDefault: boolean; active: boolean }>>;
    getSettings(tx: Tx, scope: FinanceScope): Promise<{ posCardAccountId: string | null }>;
    categoryBySystemKey(tx: Tx, scope: FinanceScope, key: string): Promise<{ id: string }>;
  };
  provision(tx: Tx, scope: FinanceScope): Promise<void>;
};

/** A porta sobre o razão (Postgres ou memória: o mesmo código, com as dependências de cada um). */
export function ledgerCardFinance<Tx>(deps: LedgerDeps<Tx>): CardFinancePort<Tx> {
  return {
    async cardAccountId(tx, scope) {
      let accounts = await deps.setup.listBankAccounts(tx, scope);
      // F7-FIX-SEG-2 (SEG2-2): a consulta de uma IA não cria os padrões do financeiro.
      if (!isDatabaseReadOnly() && !accounts.some((account) => account.isDefault)) {
        await deps.provision(tx, scope);
        accounts = await deps.setup.listBankAccounts(tx, scope);
      }
      const settings = await deps.setup.getSettings(tx, scope);
      const fallback = accounts.find((account) => account.isDefault);
      const chosen = settings.posCardAccountId ?? fallback?.id;
      if (!chosen) {
        assertCanPrepare();
        throw new CardReconError('CARD_RECONCILIATION_BANK_ACCOUNT_NOT_FOUND', 'A empresa não tem conta padrão no financeiro. Cadastre uma conta em Financeiro > Contas.');
      }
      return chosen.toLowerCase();
    },

    async bankAccountUsable(tx, scope, id) {
      return (await deps.setup.listBankAccounts(tx, scope)).some((account) => account.id.toLowerCase() === id.toLowerCase() && account.active);
    },

    async apply(tx, scope, input) {
      const actor = actorOf(input.actorId);
      let feeDocumentId: string | null = null;
      let feeSettlementId: string | null = null;
      if (input.expenseCents > 0) {
        const category = await deps.setup.categoryBySystemKey(tx, scope, CARD_FEE_CATEGORY_KEY);
        const document = await deps.ledger.createDocument(tx, actor, scope, {
          direction: 'pagar', description: input.description.slice(0, 300), competenceDate: input.paidOn, origin: 'pdv', originRef: `cartao-taxa:${input.matchId}`,
          ownerId: input.actorId, allocations: [{ categoryId: category.id, amountCents: input.expenseCents }],
          installments: [{ dueDate: input.paidOn, amountCents: input.expenseCents }], fineBp: 0, interestMonthlyBp: 0, expectedBankAccountId: input.cardAccountId,
          paymentMethod: FEE_METHOD, notes: 'Taxa do adquirente (MDR e antecipação) descontada na liquidação do cartão; conciliação de cartões (F5-D5).',
          idempotencyKey: `cartao-taxa:${input.matchId}`,
        });
        const installment = document.installments[0]!;
        const settled = await deps.ledger.settle(tx, actor, scope, {
          installmentId: installment.id, paidOn: input.paidOn, bankAccountId: input.cardAccountId, method: FEE_METHOD, principalCents: input.expenseCents,
          fineCents: 0, interestCents: 0, discountCents: 0, source: 'pdv', sourceRef: `cartao-taxa:${input.matchId}`, idempotencyKey: `cartao-taxa-baixa:${input.matchId}`,
        });
        feeDocumentId = document.document.id;
        feeSettlementId = settled.settlement.id;
      }
      let transferId: string | null = null;
      if (input.netCents > 0 && input.bankAccountId.toLowerCase() !== input.cardAccountId.toLowerCase()) {
        const transfer = await deps.ledger.transfer(tx, actor, scope, {
          fromAccountId: input.cardAccountId, toAccountId: input.bankAccountId, amountCents: input.netCents, transferDate: input.paidOn,
          description: `Repasse do adquirente (cartão): ${input.description}`.slice(0, 300), idempotencyKey: `cartao-repasse:${input.matchId}`,
        });
        transferId = transfer.transfer.id;
      }
      return { feeDocumentId, feeSettlementId, transferId };
    },

    async reverse(tx, scope, input) {
      const actor = actorOf(input.actorId);
      const reason = `Casamento do cartão desfeito: ${input.reason}`.slice(0, 500);
      try {
        if (input.feeSettlementId) {
          await deps.ledger.reverseSettlement(tx, actor, scope, { settlementId: input.feeSettlementId, reason, idempotencyKey: `cartao-taxa-estorno:${input.matchId}` });
        }
        if (input.feeDocumentId) {
          const document = await deps.ledgerRepository.findDocument(tx, scope, input.feeDocumentId);
          const installmentIds = (document?.installments ?? []).map((row) => row.id);
          if (installmentIds.length > 0) await deps.ledger.cancelInstallments(tx, actor, scope, { installmentIds, reason });
        }
        if (input.transferId) await deps.ledger.reverseTransfer(tx, actor, scope, { transferId: input.transferId, reason });
      } catch (error) {
        // FinanceLedgerError('SETTLEMENT_RECONCILED'): a baixa da taxa já foi ligada ao extrato (F3-FIX16).
        if ((error as { code?: unknown } | null)?.code === 'SETTLEMENT_RECONCILED') throw new CardReconError('CARD_RECONCILIATION_BANK_RECONCILED');
        throw error;
      }
    },
  };
}
