/**
 * F3-E8: alvo de cada item do lote — a linha digitável do boleto ou a chave Pix do fornecedor —,
 * conferido com as funções da A2 (sem rede):
 *
 * - boleto: linha inválida → PAYMENT_TARGET_INVALID; valor impresso diferente do valor do item (o aberto
 *   do título) → PAYMENT_TARGET_AMOUNT_MISMATCH; boleto vencido antes do dia do pagamento →
 *   PAYMENT_TARGET_OVERDUE. Vencido, o banco emissor cobra juros e multa: o valor muda, então exige
 *   NOVA aprovação com o valor atualizado (o parceiro também nunca paga acima do aprovado — FIX1).
 *   Vencimento em dia sem expediente bancário pode ser pago no próximo dia útil sem atraso (A2).
 * - Pix: chave inválida → PAYMENT_TARGET_INVALID; válida volta normalizada (como o DICT espera).
 */
import { nextBankingDay } from '../../../../shared/src/banking-calendar.js';
import { boletoAmountCents, boletoDueDate, isValidLinhaDigitavel, normalizeLinhaDigitavel } from '../../../../shared/src/boleto.js';
import { detectPixKey } from '../../../../shared/src/pix.js';

export const BATCH_PAYMENT_METHODS = ['boleto', 'pix_chave'] as const;
export type BatchPaymentMethod = (typeof BATCH_PAYMENT_METHODS)[number];

export type PaymentTargetErrorCode = 'PAYMENT_TARGET_INVALID' | 'PAYMENT_TARGET_AMOUNT_MISMATCH' | 'PAYMENT_TARGET_OVERDUE';

export type PaymentTargetCheck =
  | { ok: true; normalized: string; boletoDueDate: string | null }
  | { ok: false; code: PaymentTargetErrorCode; message: string };

const DATE = /^\d{4}-\d{2}-\d{2}$/u;

function fail(code: PaymentTargetErrorCode, message: string): PaymentTargetCheck {
  return { ok: false, code, message };
}

/** Vencimento do boleto já passou no dia do pagamento (dia sem expediente → próximo dia útil). */
export function isBoletoOverdue(linha: string, payOn: string): boolean {
  if (!DATE.test(payOn)) return true;
  const due = boletoDueDate(linha, payOn);
  if (due === null) return false;
  return nextBankingDay(due) < payOn;
}

export function checkPaymentTarget(input: { method: BatchPaymentMethod; target: string; amountCents: number; payOn: string }): PaymentTargetCheck {
  if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) return fail('PAYMENT_TARGET_INVALID', 'Valor do item inválido.');
  if (typeof input.target !== 'string' || input.target.trim().length === 0 || input.target.length > 200) {
    return fail('PAYMENT_TARGET_INVALID', 'Informe a linha digitável do boleto ou a chave Pix do fornecedor.');
  }
  if (input.method === 'boleto') {
    const linha = normalizeLinhaDigitavel(input.target);
    if (!isValidLinhaDigitavel(linha)) return fail('PAYMENT_TARGET_INVALID', 'Linha digitável inválida. Confira os números do boleto.');
    const embedded = boletoAmountCents(linha);
    if (embedded !== null && embedded !== input.amountCents) {
      return fail('PAYMENT_TARGET_AMOUNT_MISMATCH', 'O valor impresso no boleto é diferente do valor do título. Confira o boleto ou ajuste o título antes de montar o lote.');
    }
    if (isBoletoOverdue(linha, input.payOn)) {
      return fail('PAYMENT_TARGET_OVERDUE', 'Boleto vencido: o valor muda com juros e multa. Peça o boleto atualizado ao fornecedor e monte o item de novo (exige nova aprovação).');
    }
    return { ok: true, normalized: linha, boletoDueDate: DATE.test(input.payOn) ? boletoDueDate(linha, input.payOn) : null };
  }
  if (input.method === 'pix_chave') {
    const key = detectPixKey(input.target);
    if (!key) return fail('PAYMENT_TARGET_INVALID', 'Chave Pix inválida. Use CPF, CNPJ, e-mail, celular com +55 ou chave aleatória do fornecedor.');
    return { ok: true, normalized: key.normalized, boletoDueDate: null };
  }
  return fail('PAYMENT_TARGET_INVALID', 'Forma de pagamento do item inválida: use boleto ou pix_chave.');
}
