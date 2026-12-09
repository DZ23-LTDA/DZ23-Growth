/**
 * F3-I6 — confere a linha digitável e a chave Pix ANTES de mandar, com as mesmas funções do servidor
 * (`backend/shared/src`, "compartilhado com o front"): o erro aparece no campo certo, sem ir ao servidor. O servidor
 * confere de novo e é quem manda (`PAYMENT_BATCH_ITEMS_INVALID`, por item).
 */
import { nextBankingDay } from "../../../backend/shared/src/banking-calendar";
import { boletoAmountCents, boletoDueDate, isValidLinhaDigitavel, normalizeLinhaDigitavel } from "../../../backend/shared/src/boleto";
import { detectPixKey } from "../../../backend/shared/src/pix";

import type { BatchPaymentMethod } from "./api";
import { brl } from "./format";

/** Texto do erro, ou `null` quando o alvo está certo para este valor (centavos) e este dia de pagamento. */
export function checkTarget(input: { method: BatchPaymentMethod; target: string; amountCents: number; payOn: string }): string | null {
  const text = input.target.trim();
  if (text.length === 0) return input.method === "boleto" ? "Informe a linha digitável do boleto." : "Informe a chave Pix do fornecedor.";
  if (input.method === "pix_chave") {
    return detectPixKey(text) ? null : "Chave Pix inválida. Use CPF, CNPJ, e-mail, celular com +55 ou chave aleatória do fornecedor.";
  }
  const linha = normalizeLinhaDigitavel(text);
  if (!isValidLinhaDigitavel(linha)) return "Linha digitável inválida. Confira os números do boleto.";
  const embedded = boletoAmountCents(linha);
  if (embedded !== null && embedded !== input.amountCents) {
    return `O valor do boleto (${brl(embedded)}) é diferente do valor da conta (${brl(input.amountCents)}).`;
  }
  const due = /^\d{4}-\d{2}-\d{2}$/u.test(input.payOn) ? boletoDueDate(linha, input.payOn) : null;
  if (due !== null && nextBankingDay(due) < input.payOn) return "Boleto vencido: peça o boleto atualizado ao fornecedor (o valor muda com juros e multa).";
  return null;
}

/**
 * A tela nunca mostra a chave nem a linha inteiras (dado pessoal do favorecido; celular à vista de todos).
 * Mesma máscara do servidor na trilha (`maskPixKey`): e-mail com 2 letras + domínio; chave aleatória 4 + 4;
 * CPF/CNPJ/telefone só os 4 últimos dígitos. Boleto: 5 primeiros e 6 últimos dígitos.
 */
export function maskTarget(method: BatchPaymentMethod, target: string): string {
  const value = String(target ?? "").trim();
  if (method === "boleto") {
    const digits = normalizeLinhaDigitavel(value);
    return digits.length > 11 ? `${digits.slice(0, 5)}…${digits.slice(-6)}` : "…";
  }
  const at = value.lastIndexOf("@");
  if (at > 0) return `${value.slice(0, Math.min(2, at - 1))}…${value.slice(at)}`;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)) return `${value.slice(0, 4)}…${value.slice(-4)}`;
  const digits = value.replace(/\D/gu, "");
  return digits.length >= 4 ? `…${digits.slice(-4)}` : "…";
}
