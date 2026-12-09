/**
 * F3-I6 — textos e formatos do pagamento em lote e do DDA. Dinheiro sempre em centavos inteiros; só na hora de mostrar
 * vira "R$ 1.234,56". Datas `AAAA-MM-DD` viram "10/12/2026" sem passar por `Date` local (sem fuso).
 */
import { dayBr, dayTimeBr } from "@/features/charges/format";
import { brl, dateBr, parseMoneyCents } from "@/features/finance/format";

import type { ApprovalPolicy, BatchItemStatus, BatchStatus, DdaStatus, SendSummary } from "./api";

export { brl, dateBr, dayBr, dayTimeBr, parseMoneyCents };

export const BATCH_STATUS_LABEL: Record<BatchStatus, string> = {
  rascunho: "Rascunho",
  aguardando_aprovacao: "Aguardando aprovação",
  aprovado: "Aprovado",
  enviado: "Enviado ao banco",
  concluido: "Concluído",
  parcial: "Concluído com itens sem pagamento",
  recusado: "Recusado",
  cancelado: "Cancelado",
  interrompido: "Parado: precisa de atenção",
};

export const ITEM_STATUS_LABEL: Record<BatchItemStatus, string> = {
  pendente: "Ainda não enviado",
  enviando: "Enviando",
  agendado: "Agendado no banco",
  pago: "Pago",
  falhou: "Não foi pago",
  cancelado: "Cancelado",
  verificar: "A conferir",
};

export const METHOD_LABEL = { boleto: "Boleto", pix_chave: "Pix por chave" } as const;

export const DDA_STATUS_LABEL: Record<DdaStatus, string> = {
  novo: "Novos",
  lancado: "Lançados",
  vinculado: "Ligados a uma conta",
  ignorado: "Ignorados",
  pago: "Pagos",
};

/** Lotes que ainda aceitam mudar os itens, cancelar ou decidir (antes do envio). */
export const EDITABLE_STATUSES: readonly BatchStatus[] = ["rascunho", "aguardando_aprovacao", "aprovado"];

export function approvalsText(required: number): string {
  return required === 1 ? "Precisa de 1 aprovação" : `Precisa de ${required} aprovações`;
}

/** Quantas aprovações a faixa pede para este total (centavos); `null` se nenhuma faixa cobre. */
export function requiredApprovalsFor(totalCents: number, policies: readonly ApprovalPolicy[]): number | null {
  const found = policies.find((policy) => totalCents >= policy.minCents && (policy.maxCents === null || totalCents <= policy.maxCents));
  return found ? found.requiredApprovals : null;
}

/** CPF ou CNPJ do beneficiário: só o final (CNPJ: filial e dígitos; CPF: dígitos). */
export function maskDocument(document: string): string {
  const digits = String(document ?? "").replace(/\D/gu, "");
  if (digits.length === 14) return `••.•••.•••/${digits.slice(8, 12)}-${digits.slice(12)}`;
  if (digits.length === 11) return `•••.•••.•••-${digits.slice(9)}`;
  return digits.length > 2 ? `•••${digits.slice(-2)}` : "—";
}

const SP_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" });

/** Hoje no fuso de Brasília (`AAAA-MM-DD`): a data mínima do pagamento. O servidor confere de novo. */
export function todayIso(now: Date = new Date()): string {
  return SP_DAY.format(now);
}

/** Resultado do envio em uma frase: "Enviado ao banco: 1 pago e 1 agendado." */
export function summaryText(summary: SendSummary): string {
  const parts: string[] = [];
  if (summary.paid > 0) parts.push(`${summary.paid} ${summary.paid === 1 ? "pago" : "pagos"}`);
  if (summary.scheduled > 0) parts.push(`${summary.scheduled} ${summary.scheduled === 1 ? "agendado" : "agendados"}`);
  if (summary.failed > 0) parts.push(`${summary.failed} sem pagamento`);
  if (summary.uncertain > 0) parts.push(`${summary.uncertain} aguardando confirmação do banco`);
  const text = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} e ${parts[parts.length - 1]}` : (parts[0] ?? "nada foi enviado");
  return `Enviado ao banco: ${text}.`;
}
