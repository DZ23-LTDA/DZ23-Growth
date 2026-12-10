/**
 * F3-I3 — formatos da conciliação: dinheiro em CENTAVOS INTEIROS (nunca ponto flutuante), datas AAAA-MM-DD
 * mostradas como DD/MM/AAAA, "confiança" em palavras e os textos em português simples das sugestões.
 */

import type { Suggestion } from "./api";

const THOUSANDS = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 0 });
const MINUS = "−";

/** 123456 → "R$ 1.234,56"; negativo → "-R$ 10,00". Só aritmética inteira. */
export function formatCents(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(Math.trunc(cents));
  return `${sign}R$ ${THOUSANDS.format(Math.trunc(abs / 100))},${String(abs % 100).padStart(2, "0")}`;
}

/** Com sinal sempre visível: entrada "+R$ 10,00", saída "−R$ 10,00" (sinal de menos de verdade). */
export function formatSignedCents(cents: number): string {
  if (cents === 0) return formatCents(0);
  return `${cents > 0 ? "+" : MINUS}${formatCents(Math.abs(cents))}`;
}

/** Texto de um campo de valor: 123456 → "1.234,56"; -5 → "-0,05". */
export function centsToInput(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(Math.trunc(cents));
  return `${sign}${THOUSANDS.format(Math.trunc(abs / 100))},${String(abs % 100).padStart(2, "0")}`;
}

/**
 * "1.234,56" → 123456. Aceita sinal, vírgula decimal e ponto de milhar; "12.50" (ponto com 1 ou 2 casas) vale decimal.
 * Qualquer outra coisa (vazio, letras, 3 casas) → `null`. Nunca passa por ponto flutuante.
 */
export function parseMoneyInput(text: string): number | null {
  const raw = text.trim().replace(/\s+/gu, "").replace(/^R\$/iu, "").replace(MINUS, "-");
  if (!raw) return null;
  const negative = raw.startsWith("-");
  const body = raw.replace(/^[-+]/u, "");
  let reais: string;
  let centsText = "00";
  if (body.includes(",")) {
    const [whole, decimals, ...rest] = body.split(",");
    if (rest.length > 0 || !/^\d{1,3}(\.\d{3})*$|^\d+$/u.test(whole ?? "") || !/^\d{1,2}$/u.test(decimals ?? "")) return null;
    reais = (whole ?? "").replaceAll(".", "");
    centsText = (decimals ?? "").padEnd(2, "0");
  } else if (/^\d{1,3}(\.\d{3})+$/u.test(body)) {
    reais = body.replaceAll(".", "");
  } else if (/^\d+\.\d{1,2}$/u.test(body)) {
    const [whole, decimals] = body.split(".");
    reais = whole ?? "0";
    centsText = (decimals ?? "").padEnd(2, "0");
  } else if (/^\d+$/u.test(body)) {
    reais = body;
  } else {
    return null;
  }
  const cents = Number(reais) * 100 + Number(centsText);
  if (!Number.isSafeInteger(cents)) return null;
  return negative ? -cents : cents;
}

/** "2026-12-05" → "05/12/2026". */
export function formatDateBr(iso: string | null | undefined): string {
  if (!iso) return "";
  const [year, month, day] = iso.slice(0, 10).split("-");
  return `${day}/${month}/${year}`;
}

/** "2026-12-05" → "05/12". */
export function formatDayMonth(iso: string | null | undefined): string {
  return formatDateBr(iso).slice(0, 5);
}

/** Data e hora do servidor (ISO) → "05/12/2026 14:30" no horário de Brasília. */
export function formatDateTimeBr(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const parts = new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(date);
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${pick("day")}/${pick("month")}/${pick("year")} ${pick("hour")}:${pick("minute")}`;
}

/* ------------------------------------------------------------------------------------------------
 * Confiança em palavras
 * ---------------------------------------------------------------------------------------------- */

export type ConfidenceLevel = "quase_certo" | "provavel" | "confira";

export function confidenceLevel(confidence: number): ConfidenceLevel {
  if (confidence >= 90) return "quase_certo";
  if (confidence >= 70) return "provavel";
  return "confira";
}

export const CONFIDENCE_LABEL: Record<ConfidenceLevel, string> = {
  quase_certo: "Quase certo",
  provavel: "Provável",
  confira: "Confira",
};

/* ------------------------------------------------------------------------------------------------
 * Sugestão "baixa que já existe": o servidor explica em `reasons[0]`; a tela diz em uma frase curta.
 * ---------------------------------------------------------------------------------------------- */

const EXISTING_REASON = /^Dinheiro já baixado em (\d{2}\/\d{2})\/\d{4} \((.+?)\): (.*?)\.?$/u;

/** O que a tarifa do provedor (F3-TARIFA) traz no nome do lançamento. */
export const PROVIDER_FEE_MARK = "Tarifa do provedor";

/** O `origin` da sugestão `baixa_existente` (ver `Suggestion.origin`). */
export type ExistingOrigin = NonNullable<Suggestion["origin"]>;

export interface ExistingSettlementInfo {
  /** "05/12". */
  dayMonth: string;
  /** Origem como o servidor escreve: "cobrança paga", "baixa manual", "PDV"… */
  source: string;
  description: string;
  providerFee: boolean;
}

/** Como o servidor escreve cada `origin.source` (as chaves de `existingSettlementHeadline`). */
const SOURCE_TEXT: Record<string, string> = {
  manual: "baixa manual",
  conciliacao: "conciliação",
  cobranca: "cobrança paga",
  pdv: "PDV",
  lote: "pagamento em lote",
  migracao: "migração",
  renegociacao: "renegociação",
};

/** "2026-12-05" → "05/12". */
function dayMonthOf(isoDate: string): string | null {
  const match = /^\d{4}-(\d{2})-(\d{2})/u.exec(isoDate);
  return match ? `${match[2]}/${match[1]}` : null;
}

/**
 * Lê o `origin` estruturado da sugestão (F3-FIX10); sem ele (servidor antigo) lê o texto de `reasons[0]`.
 * Com os dois, o estruturado manda: o texto do servidor pode mudar sem a tela errar.
 */
export function existingSettlementInfo(reasons: readonly string[], origin?: ExistingOrigin): ExistingSettlementInfo | null {
  const match = EXISTING_REASON.exec(reasons[0] ?? "");
  const description = match?.[3] ?? "";
  const dayMonth = origin ? dayMonthOf(origin.paidOn) : null;
  if (origin && dayMonth) {
    return {
      dayMonth,
      source: SOURCE_TEXT[origin.source] ?? origin.source,
      description,
      providerFee: origin.providerFee,
    };
  }
  if (!match) return null;
  return { dayMonth: match[1] ?? "", source: match[2] ?? "", description, providerFee: description.includes(PROVIDER_FEE_MARK) };
}

/** "Já foi pago por cobrança em 05/12 — só ligar". */
export function existingSettlementHeadline(info: ExistingSettlementInfo | null): string {
  if (!info) return "Este dinheiro já tem baixa — só ligar";
  if (info.providerFee) return "Tarifa do provedor (registrada automaticamente)";
  const by: Record<string, string> = {
    "cobrança paga": "pago por cobrança",
    "baixa manual": "baixado à mão",
    PDV: "recebido no PDV",
    "pagamento em lote": "pago em lote",
    "conciliação": "baixado pela conciliação",
    "migração": "trazido da migração",
    "renegociação": "baixado pela renegociação",
  };
  return `Já foi ${by[info.source] ?? `baixado (${info.source})`} em ${info.dayMonth} — só ligar`;
}

/* ------------------------------------------------------------------------------------------------
 * Mensagens por código (o lote devolve só o código de cada linha que falhou)
 * ---------------------------------------------------------------------------------------------- */

export const CODE_MESSAGES: Record<string, string> = {
  RECONCILIATION_INPUT_INVALID: "Dados da conciliação inválidos. Confira os campos e tente de novo.",
  RECONCILIATION_TRANSACTION_NOT_FOUND: "Lançamento do extrato não encontrado (ou fora das contas do seu perfil). Atualize a lista.",
  RECONCILIATION_ALREADY_RECONCILED: "Este lançamento do extrato já foi conciliado ou ignorado.",
  RECONCILIATION_DUPLICATE_RECONCILED: "Esta é a mesma transação de outro lançamento já conciliado. Ignore este como duplicata.",
  RECONCILIATION_AMOUNT_MISMATCH: "A soma das baixas não bate com o valor do lançamento.",
  RECONCILIATION_EXISTING_SETTLEMENT: "Este dinheiro já tem baixa. Ligue o lançamento à baixa que já existe.",
  RECONCILIATION_SETTLEMENT_UNAVAILABLE: "Esta baixa não pode ser ligada: é de outra conta, foi estornada ou já está ligada a outro lançamento.",
  RECONCILIATION_DIRECTION_MISMATCH: "Entrada no extrato liga só a conta a receber; saída, só a conta a pagar.",
  RECONCILIATION_TRANSFER_INVALID: "Transferência: escolha uma saída e uma entrada do mesmo valor, em contas diferentes e ainda sem conciliar.",
  RECONCILIATION_SUGGESTION_NOT_FOUND: "A sugestão não existe mais para este lançamento. Atualize a tela e escolha de novo.",
  ACCESS_ACTION_DENIED: "Você não tem permissão para ignorar lançamentos",
  RECONCILIATION_ITEM_FAILED: "Não foi possível conciliar esta linha. Tente de novo ou confirme uma por uma.",
  FINANCE_BANK_ACCOUNT_INACTIVE: "A conta bancária está desativada.",
  AUDIT_WRITE_FAILED: "O registro de quem fez não foi gravado, então nada foi feito. Tente de novo.",
};

const FORBIDDEN_LINE = "O seu perfil não tem permissão para esta ação nesta linha (por exemplo, ignorar duplicata pede “Conciliação: editar”). Peça a quem administra a empresa ou faça esta linha por outro caminho.";

export function messageForCode(code: string | undefined): string {
  if (code && !CODE_MESSAGES[code] && /^(ACCESS_|FORBIDDEN|.*(_FORBIDDEN|_PERMISSION_DENIED|_SCOPE_DENIED)$)/u.test(code)) return FORBIDDEN_LINE;
  return (code && CODE_MESSAGES[code]) || "Não foi possível conciliar esta linha. Tente de novo.";
}

/* ------------------------------------------------------------------------------------------------
 * Extrato em PDF: motivos de dúvida de cada linha
 * ---------------------------------------------------------------------------------------------- */

export const PDF_REASON_TEXT: Record<string, string> = {
  sinal_incerto: "Não deu para saber se é entrada ou saída",
  data_fora_do_periodo: "Data fora do período do extrato",
  saldo_da_linha_nao_bate: "O saldo desta linha não fecha",
  valor_ilegivel: "Valor ilegível — digite o valor",
  data_ilegivel: "Data ilegível — digite a data",
  sem_descricao: "Sem descrição",
};

export const PDF_PROBLEM_TEXT: Record<string, string> = {
  confirmacao_obrigatoria: "Escolha Importar ou Não importar",
  valor_ou_data_ausente: "Falta a data ou o valor",
  data_fora_do_periodo: "A data ficou fora do período do extrato",
  linha_desconhecida: "Linha não encontrada. Atualize a tela",
};
