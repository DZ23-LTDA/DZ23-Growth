import { deterministicUuid } from '../../../shared/src/deterministic-id.js';
import { buildAccountingEvent, competenceOf } from './accounting-event.builder.js';

import type { AccountingEventPayload, AccountingScope } from './accounting-event.js';

/**
 * F3-FIX8 (C): o evento `finance.bank_account.opening_balance_set` montado num lugar só — a tela de contas
 * (FinanceSetupService, F3-AE + F3-FIX7b achado B) e a importação de saldo inicial (alvo bank-opening-balances,
 * importar e desfazer) emitem o MESMO evento para a mesma mudança.
 *
 * - Valor fora do razão (o saldo inicial é campo da conta): a linha é a diferença em relação ao anterior, na data de
 *   abertura; só a data mudou → sem linha (fato informativo).
 * - Id do fato ESTÁVEL, sem relógio de parede: a conta, o antes/depois do saldo e da abertura e a versão da conta
 *   antes da mudança (`updated_at`, gravado pelo banco). Repetir a mesma mudança dá o mesmo fato; uma mudança nova
 *   parte de outra versão e vira outro fato. Conta criada com saldo: o fato é o id da conta.
 * - Sem dado bancário (agência/número) nem nome da conta no evento.
 */
export const OPENING_BALANCE_FACT_INFO = 'dz23:acc-fact-opening-balance:v1';

/** O que o evento precisa da conta (o mesmo formato de `FinanceBankAccount`, sem depender do financeiro). */
export type OpeningBalanceAccount = { id: string; openingBalanceCents: number; openingDate: string; updatedAt: string };

/** Id do fato de uma mudança de saldo inicial/abertura (o mesmo da tela de contas desde a F3-FIX7b). */
export function openingBalanceFactId(before: OpeningBalanceAccount, after: Pick<OpeningBalanceAccount, 'id' | 'openingBalanceCents' | 'openingDate'>): string {
  return deterministicUuid(OPENING_BALANCE_FACT_INFO, [after.id, String(before.openingBalanceCents), String(after.openingBalanceCents), before.openingDate,
    after.openingDate, before.updatedAt]);
}

/** Saldo ou data de abertura mudou (sem mudança não há fato). */
export function openingBalanceChanged(before: Pick<OpeningBalanceAccount, 'openingBalanceCents' | 'openingDate'>,
  after: Pick<OpeningBalanceAccount, 'openingBalanceCents' | 'openingDate'>): boolean {
  return before.openingBalanceCents !== after.openingBalanceCents || before.openingDate !== after.openingDate;
}

export function openingBalanceAccountingEvent(scope: AccountingScope, input: {
  after: Pick<OpeningBalanceAccount, 'id' | 'openingBalanceCents' | 'openingDate'>;
  /** `null` = conta criada agora (o fato é o id da conta). */
  before: OpeningBalanceAccount | null;
  actorId: string;
  auditAction: string;
  /** Padrão: o derivado de antes/depois (ou o id da conta, na criação). */
  factId?: string;
  /** F3-FIX9: fuso de negócio da empresa; sem ele, America/Sao_Paulo. */
  timeZone?: string;
}): AccountingEventPayload {
  const { after, before } = input;
  const delta = after.openingBalanceCents - (before?.openingBalanceCents ?? 0);
  const factId = input.factId ?? (before ? openingBalanceFactId(before, after) : after.id);
  return buildAccountingEvent(scope, {
    type: 'finance.bank_account.opening_balance_set', occurredOn: after.openingDate, competence: competenceOf(after.openingDate),
    source: { domain: 'finance', entity: 'fin_bank_accounts', entityId: after.id, eventId: factId }, direction: null,
    lines: delta === 0 ? [] : [{ role: 'saldo_inicial', amountCents: delta, basis: null, categoryId: null, costCenterId: null, bankAccountId: after.id, ledgerEntryId: null }],
    refs: {}, actor: { actorId: input.actorId, actorKind: 'user' }, auditAction: input.auditAction,
    ...(input.timeZone ? { timeZone: input.timeZone } : {}),
  });
}
