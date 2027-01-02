/**
 * R27-AVISO (R-27-33): os textos do aviso, os mesmos no sino e na faixa de Notas fiscais. Depois da virada o texto só diz a
 * situação e com quem falar: não promete solução (PEND-155).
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

/** Depois da virada, na linha de cada venda: o que falta para poder emitir. */
export const lockedStep = (year: string): string => `Não dá para emitir pelo DZ23: a nota de venda de ${year} não está liberada nesta data. Veja com o contador o que fazer com esta venda.`;

/** Venda com data do ano que passou, mas gravada só depois da virada: a data digitada não basta para emitir com as regras antigas. */
export const recordedLateStep = (recordedOn: string, year: string): string =>
  `Não dá para emitir pelo DZ23: a venda tem data de ${year}, mas só foi gravada aqui em ${dateBr(recordedOn)}. Veja com o contador; se ela já tem nota por outro sistema, marque a venda.`;

/** Cupom recusado por atraso, depois da virada: a orientação, que muda se ele saiu em contingência, está na nota com as fontes. */
export const lateReceiptStep = (year: string): string => `O cupom desta venda de ${year} chegou atrasado à SEFAZ, foi recusado e está sem autorização. Veja o que fazer e leve ao contador.`;

export function yearEndTexts(data: YearEndPending): { title: string; value: string; action: string } {
  const { count, cents } = data.pending;
  const year = data.deadline.slice(0, 4);
  const sales = `${countText(count)} ${count === 1 ? "venda" : "vendas"} de ${year}`;
  const value = `Valor: ${brl(cents)}.`;
  if (data.phase === "antes_da_virada") {
    const when = data.today === data.deadline ? `Emita hoje, ${dateBr(data.deadline)}` : `Emita até ${dateBr(data.deadline)}`;
    return { title: `${sales} ainda sem nota`, value, action: `${when}: a data da nota deve ser a da venda. Depois dessa data, confirme com o contador antes de emitir.` };
  }
  return {
    title: `${sales} ${count === 1 ? "ficou" : "ficaram"} sem nota`,
    value,
    action: data.phase === "liberada" ? `Confirme com o contador e emita a nota. A nota de serviço (NFS-e) de ${year} ainda não sai pelo DZ23.` : `A emissão está travada: a nota de venda de ${year} não está liberada nesta data. Fale com o contador sobre o que fazer.`,
  };
}