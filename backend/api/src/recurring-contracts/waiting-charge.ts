/**
 * R-R27-B6-06: a cobrança do contrato que esperou a empresa dizer se o cliente é particular ou órgão público não nasce vencida. A competência
 * e a ordem no contrato continuam as originais; o vencimento passa a ser o dia em que ela sai mais o prazo que o contrato já dá
 * (`generateDaysBefore`), ou a data que a pessoa escolheu. Parcela, título, régua, multa e juros leem esse vencimento. O mesmo vale quando a
 * espera é do próprio DZ23 (regras de imposto por carregar, ou nota ainda não liberada). Atraso por outro motivo não muda de vencimento.
 * O que se sabe da espera fica na própria tarefa avisada: `billingDueDate` (escolhido) e `releasedOn` (saiu).
 */
import { businessDateOf } from '../../../shared/src/business-date.js';
import { competenceOf } from '../../../shared/src/recurrence.js';
import { addDays } from '../sales/sales-totals.js';
import { ContractApiError, contractNotFound, contractsTimeZoneOf } from './contracts.service.js';

import type { ContractNoticePort } from './adjustment.service.js';
import type { ContractsContext, ContractsStore } from './contracts.service.js';

export const BUYER_WAIT_CODE = 'PUBLIC_BUYER_UNCONFIRMED';
const RULES_WAIT_CODE = 'FISCAL_RULES_OUTDATED';
const RELEASE_WAIT_CODE = 'SALES_FISCAL_NOT_READY';
/** As recusas que podem ser espera. Só é espera a tarefa que nasceu com `advice`. */
export const WAIT_CODES: readonly string[] = [BUYER_WAIT_CODE, RULES_WAIT_CODE, RELEASE_WAIT_CODE];

/** A espera é do DZ23? Com um motivo da empresa no meio (cadastro, certificado), não. */
export function isOurDelay(code: string, reasons: ReadonlyArray<{ code: string }>): boolean {
  return code === RULES_WAIT_CODE || (code === RELEASE_WAIT_CODE && reasons.length > 0 && reasons.every((reason) => reason.code === 'FISCAL_RELEASE_BLOCKED'));
}
/** Escolher uma data além disto é engano de digitação. */
export const MAX_WAITED_DUE_DAYS = 365;

export interface ChargeWait {
  code: string;
  competence: string;
  /** Vencimento escolhido pela pessoa. */
  billingDueDate?: string;
  /** Dia em que a cobrança deixou de segurar as seguintes: saiu, ou ficou sozinha à espera da resposta. */
  releasedOn?: string;
}

/** A espera que vale para a competência: a dela, ou a da anterior que segurou o contrato até o dia de esta ser gerada, ou depois. */
export function waitOf(waits: readonly ChargeWait[], competence: string, generationDate: string): ChargeWait | undefined {
  const own = waits.filter((wait) => wait.competence === competence);
  return own.find((wait) => wait.billingDueDate !== undefined) ?? own[0]
    ?? waits.filter((wait) => wait.competence < competence && wait.releasedOn !== undefined && wait.releasedOn >= generationDate).sort((a, b) => b.competence.localeCompare(a.competence))[0];
}

export function waitedDueDate(input: { today: string; dueDate: string; termDays: number; chosen?: string | undefined }): string {
  if (input.chosen !== undefined && input.chosen >= input.today) return input.chosen;
  const earliest = addDays(input.today, input.termDays);
  return input.dueDate < earliest ? earliest : input.dueDate;
}

/** "2027-02-10" → "10/02/2027". */
export const dateLabel = (date: string): string => date.split('-').reverse().join('/');

/** O que a tarefa diz antes da resposta. */
export function waitingText(input: { today: string; dueDate: string; newDueDate: string; chosen: boolean }): string {
  const why = input.newDueDate === input.dueDate ? '' : input.chosen ? ', a data escolhida' : `, porque o vencimento original (${dateLabel(input.dueDate)}) já passou ou ficou perto demais`;
  return `Respondendo hoje (${dateLabel(input.today)}), a cobrança sairá com vencimento em ${dateLabel(input.newDueDate)}${why}, sem multa nem juros pelo tempo de espera. `
    + 'As cobranças dos meses seguintes que esperarem junto saem com a mesma regra. Para escolher outra data antes de responder, abra Notas fiscais, em "Clientes sem tipo de comprador".';
}

/** O que a tarefa diz enquanto a espera é do DZ23. */
export const ourDelayText = (today: string, newDueDate: string): string => `Você não precisa cobrar por fora: a cobrança sai sozinha quando isso for resolvido. Saindo hoje (${dateLabel(today)}), `
  + `vence em ${dateLabel(newDueDate)}, sem multa nem juros pelo tempo de espera. Se você já cobrou este mês com uma venda ou uma conta a receber do mesmo valor para este cliente, esta tarefa pergunta antes de o contrato cobrar.`;

export const releasedText = (on: string, dueDate: string): string => `Resolvido: a cobrança saiu em ${dateLabel(on)}, com vencimento em ${dateLabel(dueDate)}.`;

export interface WaitingChargeDueDateDependencies<Tx> { store: ContractsStore<Tx>; notices: ContractNoticePort<Tx>; now: () => Date }

/** A pessoa escolhe o vencimento da cobrança que ainda espera a resposta. */
export async function chooseWaitedDueDate<Tx>(deps: WaitingChargeDueDateDependencies<Tx>, context: ContractsContext, contractId: string, input: { competence: string; dueDate: string }): Promise<{ contractId: string; competence: string; dueDate: string }> {
  const { store, notices } = deps;
  const { scope, actorId } = context;
  const seen = await store.repository.get(scope, contractId);
  if (!seen) throw contractNotFound();
  context.authorize(seen.ownerId, 'edit');
  const today = businessDateOf(deps.now(), await contractsTimeZoneOf(store, scope));
  if (input.dueDate < today || input.dueDate > addDays(today, MAX_WAITED_DUE_DAYS)) {
    throw new ContractApiError(422, 'CONTRACT_DUE_DATE_INVALID', `Escolha um vencimento de hoje (${dateLabel(today)}) até ${dateLabel(addDays(today, MAX_WAITED_DUE_DAYS))}.`);
  }
  return store.transaction(scope, async (tx) => {
    // Com o contrato travado: a rotina de cobrança relê a data com a mesma trava, e uma das duas espera a outra.
    const contract = await store.repository.lock(tx, scope, seen.id);
    context.authorize(contract.ownerId, 'edit');
    const original = contract.nextBillingDate;
    const wait = (await notices.waits(tx, scope, contract.id, input.competence)).find((item) => item.code === BUYER_WAIT_CODE && item.competence === input.competence);
    if (!wait || wait.releasedOn !== undefined || contract.status !== 'ativo' || !original || competenceOf(original) !== input.competence) {
      throw new ContractApiError(409, 'CONTRACT_CHARGE_NOT_WAITING', 'Esta cobrança não está mais esperando a resposta. Atualize a tela; se ela já saiu, mude o vencimento em Contas a receber.');
    }
    await notices.updateWait(tx, scope, { code: BUYER_WAIT_CODE, contractId: contract.id, competence: input.competence }, {
      billingDueDate: input.dueDate, advice: waitingText({ today, dueDate: original, newDueDate: input.dueDate, chosen: true }),
    }, actorId);
    await context.audit({
      action: 'contract.billing.due_date', resource: 'sales_contracts', recordId: contract.id, scope,
      summary: `Contrato nº ${contract.number}: a cobrança de ${input.competence.split('-').reverse().join('/')}, que espera o tipo de comprador, sairá com vencimento em ${dateLabel(input.dueDate)}`,
      before: { competence: input.competence, dueDate: wait.billingDueDate ?? original }, after: { competence: input.competence, dueDate: input.dueDate },
    }, store.auditTransaction(tx));
    return { contractId: contract.id, competence: input.competence, dueDate: input.dueDate };
  });
}