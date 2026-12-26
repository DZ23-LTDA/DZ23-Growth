/** R27 (REV-B6, achado 5): os textos do aviso, os mesmos no sino e na faixa de Notas fiscais. */
import { countText, dateBr } from "../format";

import type { BuyerToIdentify, BuyersToIdentify, WaitingCharge } from "./api";

export function buyersTexts(data: BuyersToIdentify): { title: string; detail: string } {
  const { unanswered, publicBodies, started } = data;
  const day = dateBr(data.startsOn);
  const one = publicBodies === 1;
  const bodies = `${countText(publicBodies)} ${one ? "órgão público" : "órgãos públicos"} com contrato, orçamento ou ordem de serviço em aberto`;
  const refused = `${started ? "Por enquanto, a venda" : `De ${day} em diante, a venda`} para ${one ? "ele" : "eles"} é recusada, até o DZ23 calcular a redução das compras públicas.`;
  if (unanswered === 0) return { title: bodies, detail: refused };
  const single = unanswered === 1;
  const who = single ? "dele" : "deles";
  const lead = started
    ? `A venda e a cobrança do contrato ${who} esperam a resposta: é particular ou órgão público?`
    : `Responda antes de ${day}: dessa data em diante, a venda e a cobrança do contrato ${who} esperam saber se é particular ou órgão público.`;
  return {
    title: `${countText(unanswered)} ${single ? "cliente com CNPJ sem tipo de comprador" : "clientes com CNPJ sem tipo de comprador"}`,
    detail: publicBodies > 0 ? `${lead} Além disso, ${bodies}. ${refused}` : lead,
  };
}

/** "A cobrança de 01/2027 do contrato nº 7 sairá com vencimento em 25/01/2027 se você responder hoje." */
export function waitingChargeText({ competence, contractNumber, originalDueDate, dueDate }: WaitingCharge): string {
  const text = `A cobrança de ${competence.split("-").reverse().join("/")} do contrato nº ${contractNumber} sairá com vencimento em ${dateBr(dueDate)} se você responder hoje`;
  return dueDate === originalDueDate ? `${text}.` : `${text}, no lugar de ${dateBr(originalDueDate)}, sem multa nem juros pela espera.`;
}

const some = (count: number, one: string, many: string): string[] => (count > 0 ? [`${countText(count)} ${count === 1 ? one : many}`] : []);

export const openWorkText = (buyer: BuyerToIdentify): string => [
  ...some(buyer.contracts, "contrato", "contratos"), ...some(buyer.quotes, "orçamento ou pedido", "orçamentos ou pedidos"), ...some(buyer.serviceOrders, "ordem de serviço", "ordens de serviço"),
].join(" · ");
