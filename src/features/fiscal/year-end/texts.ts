/**
 * R27-AVISO (R-27-33): os textos do aviso, os mesmos no sino e na faixa de Notas fiscais. Depois da virada o texto só diz a
 * situação e com quem falar: não promete solução (R-27-32, PEND-155).
 */
import { brl, countText, dateBr } from "../format";

import type { SaleNoteMarkKind, YearEndPending, YearEndSituation } from "./api";

export const YEAR_END_SITUATION_LABELS: Record<YearEndSituation, string> = {
  sem_nota: "Sem nota",
  rejeitada: "Nota rejeitada",
  nota_de_teste: "Só nota de teste",
  em_processamento: "Nota em processamento",
  sem_configuracao: "Antes da configuração fiscal",
};

export const MARK_KIND_LABELS: Record<SaleNoteMarkKind, string> = { outro_sistema: "Nota emitida por outro sistema", dispensada: "Dispensada de nota" };

export function yearEndTexts(data: YearEndPending): { title: string; value: string; action: string } {
  const { count, cents } = data.pending;
  const year = data.deadline.slice(0, 4);
  const sales = `${countText(count)} ${count === 1 ? "venda" : "vendas"} de ${year}`;
  const value = `Valor: ${brl(cents)}.`;
  if (data.phase === "antes_da_virada") {
    const when = data.today === data.deadline ? `Emita hoje, ${dateBr(data.deadline)}` : `Emita até ${dateBr(data.deadline)}`;
    return { title: `${sales} ainda sem nota`, value, action: `${when}: depois dessa data, a nota de venda de ${year} fica travada.` };
  }
  return {
    title: `${sales} ${count === 1 ? "ficou" : "ficaram"} sem nota`,
    value,
    action: data.phase === "liberada" ? "Confirme com o contador e emita a nota." : "A emissão agora está travada, até sair uma norma. Fale com o contador sobre o que fazer.",
  };
}