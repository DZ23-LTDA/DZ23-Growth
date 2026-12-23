import type { BranchProfileKey } from "@/app/modules/branch-profiles";
import { CURRENT_PHASE, isAvailable, type Phase } from "@/app/modules/types";

import { FISCAL_NOTES_CARD } from "./homeCards";
import { OPERATIONS_CARDS, operationsCardsForBranch, type CanView } from "./operationsCardRules";

/**
 * J2-D13: as áreas que o Início mostra FORA do resumo do servidor (que já diz as dele) e que o perfil da pessoa não vê, com o nome que
 * ela lê no menu. Estoque, compras, caixa e OS só no ramo que usa cada tela (DEC-63). Sem nenhuma das contas, "Financeiro" vem do resumo.
 */
export function homeAreasNotSeen(branch: BranchProfileKey, can: CanView, phase: Phase = CURRENT_PHASE): string[] {
  const areas: string[] = [];
  if (!can("calendar")) areas.push("Agenda");
  const [receivables, payables] = [can("finance_receivables"), can("finance_payables")];
  if (receivables !== payables) areas.push(receivables ? "Contas a pagar" : "Contas a receber");
  if ((receivables || payables) && !can("bank_accounts")) areas.push("Contas bancárias");
  if (isAvailable(FISCAL_NOTES_CARD.availableFrom, phase) && !FISCAL_NOTES_CARD.access.every((resource) => can(resource))) areas.push("Notas fiscais");
  for (const id of operationsCardsForBranch(branch)) {
    const card = OPERATIONS_CARDS[id];
    if (isAvailable(card.availableFrom, phase) && !card.access.every((resource) => can(resource))) areas.push(card.title);
  }
  if (!can("sofia")) areas.push("Sofia");
  return areas;
}
