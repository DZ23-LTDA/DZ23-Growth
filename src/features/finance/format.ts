/**
 * F3-I1 — textos e formatos do Financeiro. Dinheiro sempre em centavos inteiros (`*Cents`); só na hora de
 * mostrar vira "R$ 1.234,56". Datas `AAAA-MM-DD` viram "10/12/2026" sem passar por `Date` local (sem fuso).
 */
import { formatBRL } from "../../../backend/shared/src/money";
import { parseMoneyCents } from "@/features/sales/sales-form.schema";
import type { FinancePaymentMethod, FinanceOrigin, InstallmentStatus } from "../../../backend/shared/src/finance";

export { addDaysIso, centsToInput, dateBr, parseMoneyCents, percentToBp } from "@/features/sales/sales-form.schema";

export const brl = (cents: number): string => formatBRL(cents);

/** Pontos-base → "2,5" (texto do campo de percentual). */
export function bpToInput(bp: number): string {
  const whole = Math.trunc(bp / 100);
  const frac = bp % 100;
  return frac === 0 ? String(whole) : `${whole},${String(frac).padStart(2, "0").replace(/0$/u, "")}`;
}

/** As 22 formas de pagamento do servidor, com o nome que a pessoa reconhece. */
export const PAYMENT_METHOD_LABELS: Record<FinancePaymentMethod, string> = {
  dinheiro: "Dinheiro",
  pix: "Pix",
  pix_automatico: "Pix Automático",
  boleto: "Boleto",
  boleto_pix: "Boleto com Pix",
  cartao_credito: "Cartão de crédito",
  cartao_debito: "Cartão de débito",
  link_cartao: "Cartão de crédito por link",
  transferencia: "Transferência",
  ted: "TED",
  debito_automatico: "Débito automático",
  cheque: "Cheque",
  deposito: "Depósito",
  carteira_digital: "Carteira digital",
  credito_loja: "Crédito da loja",
  vale_alimentacao: "Vale-alimentação",
  vale_refeicao: "Vale-refeição",
  vale_presente: "Vale-presente",
  cashback: "Cashback",
  permuta: "Permuta",
  a_combinar: "A combinar",
  outro: "Outro",
};

export const ORIGIN_LABELS: Record<FinanceOrigin, string> = {
  manual: "Lançamento manual",
  venda: "Venda",
  contrato: "Contrato",
  pdv: "PDV",
  comissao: "Comissão",
  conciliacao: "Conciliação bancária",
  dda: "DDA",
  importacao: "Importação",
  migracao: "Sistema antigo",
  renegociacao: "Renegociação",
  recorrencia: "Conta fixa",
  agente: "Assistente",
  cobranca: "Tarifa de cobrança",
  nota_fiscal: "Crédito de devolução (nota fiscal)",
  nota_recebida: "Nota fiscal recebida",
  // F5-C4: conta a pagar de um recebimento de compra sem nota fiscal.
  compra: "Recebimento de compra",
};

export const STATUS_LABELS: Record<InstallmentStatus | "vencida", string> = {
  aberta: "Aberta",
  parcial: "Paga em parte",
  paga: "Paga",
  cancelada: "Cancelada",
  renegociada: "Renegociada",
  vencida: "Vencida",
};

/** Situação que a pessoa vê: a do servidor, e "Vencida" só quando o servidor disse `overdue`. */
export function visibleStatus(item: { status: InstallmentStatus; overdue: boolean }): InstallmentStatus | "vencida" {
  return item.overdue && (item.status === "aberta" || item.status === "parcial") ? "vencida" : item.status;
}

export const FREQUENCY_LABELS = { mensal: "Todo mês", semanal: "Toda semana", quinzenal: "A cada 15 dias", anual: "Todo ano" } as const;

/** "Venda nº 123" / "Contrato nº 8" para origem travada com número; sem número, só o nome da origem. */
export function originBadge(origin: FinanceOrigin, documentNumber: string | null | undefined): string | null {
  if (origin === "manual") return null;
  const number = documentNumber?.trim();
  if (origin === "venda") return number ? `Venda nº ${number}` : "Veio de uma venda";
  if (origin === "contrato") return number ? `Contrato nº ${number}` : "Veio de um contrato";
  if (origin === "pdv") return number ? `Venda do PDV nº ${number}` : "Veio do PDV";
  if (origin === "comissao") return number ? `Comissão nº ${number}` : "Veio de uma comissão";
  return ORIGIN_LABELS[origin];
}

/** Para onde o selo da venda leva (o servidor entrega `originRef` no detalhe). */
export function originHref(origin: FinanceOrigin, originRef: string | null | undefined): string | null {
  if (!originRef) return null;
  if (origin === "venda") return `/dashboard/vendas?documento=${encodeURIComponent(originRef)}`;
  if (origin === "contrato") return `/dashboard/vendas?contrato=${encodeURIComponent(originRef)}`;
  return null;
}

/** Selo do título de origem travada: "Veio da Venda nº 123". Título manual não tem selo. */
export function originSeal(origin: FinanceOrigin, documentNumber: string | null | undefined): string | null {
  if (origin === "manual") return null;
  const number = documentNumber?.trim();
  if (origin === "venda") return number ? `Veio da Venda nº ${number}` : "Veio de uma venda";
  if (origin === "contrato") return number ? `Veio do Contrato nº ${number}` : "Veio de um contrato";
  if (origin === "pdv") return number ? `Veio da Venda do PDV nº ${number}` : "Veio do PDV";
  if (origin === "comissao") return number ? `Veio da Comissão nº ${number}` : "Veio de uma comissão";
  return `Origem: ${ORIGIN_LABELS[origin]}`;
}

/** "-10,00" / "+5" / "12,50" → centavos com sinal (acréscimo ou abatimento); vazio = 0; inválido = null. */
export function parseSignedCents(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const negative = trimmed.startsWith("-");
  const cents = parseMoneyCents(trimmed.replace(/^[+-]\s*/u, ""));
  if (cents === null) return null;
  return negative ? -cents : cents;
}
