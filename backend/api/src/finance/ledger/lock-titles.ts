import type { FinanceLedgerRepository } from './ledger.repository.js';
import type { FinanceScope } from './ledger.types.js';

/**
 * FIX-F6-RISCO: trava títulos inteiros para uma conta que reparte valor pelo aberto deles. Todas as parcelas num comando só
 * (ordem do id) e depois os títulos: a ordem de travas do financeiro. As parcelas de um título não mudam depois de criado,
 * então a lista lida sem trava serve; o valor aberto é que precisa ser relido depois desta chamada.
 */
export async function lockTitles<Tx>(repository: Pick<FinanceLedgerRepository<Tx>, 'findDocument' | 'lockInstallments' | 'lockDocuments'>, tx: Tx, scope: FinanceScope, documentIds: readonly string[]): Promise<void> {
  const installmentIds: string[] = [];
  for (const id of documentIds) installmentIds.push(...((await repository.findDocument(tx, scope, id))?.installments ?? []).map((row) => row.id));
  await repository.lockInstallments(tx, scope, installmentIds);
  await repository.lockDocuments(tx, scope, documentIds);
}