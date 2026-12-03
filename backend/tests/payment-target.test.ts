import { describe, expect, it } from 'vitest';

import { checkPaymentTarget, isBoletoOverdue } from '../api/src/payments/batches/payment-target.js';
import { buildBoleto } from '../scripts/simuladores/parceiro-simulador.js';

/*
 * F3-E8: alvo de cada item do lote (A2: linha digitável e chave Pix).
 *   - boleto: linha inválida → PAYMENT_TARGET_INVALID; valor embutido diferente do título →
 *     PAYMENT_TARGET_AMOUNT_MISMATCH; vencido antes do pagamento (dia sem expediente vai ao próximo dia
 *     útil) → PAYMENT_TARGET_OVERDUE (boleto vencido exige nova aprovação com o valor atualizado);
 *   - Pix: chave inválida → PAYMENT_TARGET_INVALID; válida volta normalizada.
 */
describe('F3-E8: alvo do pagamento', () => {
  const boleto = (amountCents: number, dueDate: string) => buildBoleto({ amountCents, dueDate, seed: `e8-${amountCents}-${dueDate}` }).linha;

  it('boleto válido com o valor do título → ok, linha normalizada e vencimento', () => {
    const linha = boleto(300_000, '2026-12-15');
    const formatted = `${linha.slice(0, 5)}.${linha.slice(5, 10)} ${linha.slice(10)}`;
    const check = checkPaymentTarget({ method: 'boleto', target: formatted, amountCents: 300_000, payOn: '2026-12-10' });
    expect(check).toEqual({ ok: true, normalized: linha, boletoDueDate: '2026-12-15' });
  });

  it('linha digitável inválida → PAYMENT_TARGET_INVALID', () => {
    const linha = boleto(300_000, '2026-12-15');
    const broken = `${linha.slice(0, 46)}${(Number(linha[46]) + 1) % 10}`;
    expect(checkPaymentTarget({ method: 'boleto', target: broken, amountCents: 300_000, payOn: '2026-12-10' })).toMatchObject({ ok: false, code: 'PAYMENT_TARGET_INVALID' });
    expect(checkPaymentTarget({ method: 'boleto', target: '123', amountCents: 300_000, payOn: '2026-12-10' })).toMatchObject({ ok: false, code: 'PAYMENT_TARGET_INVALID' });
  });

  it('valor impresso no boleto diferente do título → PAYMENT_TARGET_AMOUNT_MISMATCH', () => {
    expect(checkPaymentTarget({ method: 'boleto', target: boleto(300_100, '2026-12-15'), amountCents: 300_000, payOn: '2026-12-10' }))
      .toMatchObject({ ok: false, code: 'PAYMENT_TARGET_AMOUNT_MISMATCH' });
  });

  it('boleto vencido antes da data do pagamento → PAYMENT_TARGET_OVERDUE; vencendo no sábado paga na segunda sem atraso', () => {
    expect(checkPaymentTarget({ method: 'boleto', target: boleto(300_000, '2026-12-09'), amountCents: 300_000, payOn: '2026-12-10' }))
      .toMatchObject({ ok: false, code: 'PAYMENT_TARGET_OVERDUE' });
    // 12/12/2026 é sábado: pode pagar na segunda 14/12 sem atraso.
    const saturday = boleto(300_000, '2026-12-12');
    expect(checkPaymentTarget({ method: 'boleto', target: saturday, amountCents: 300_000, payOn: '2026-12-14' })).toMatchObject({ ok: true });
    expect(isBoletoOverdue(saturday, '2026-12-14')).toBe(false);
    expect(isBoletoOverdue(saturday, '2026-12-15')).toBe(true);
  });

  it('Pix: chave inválida → PAYMENT_TARGET_INVALID; e-mail, CNPJ e aleatória voltam normalizados', () => {
    expect(checkPaymentTarget({ method: 'pix_chave', target: 'não é chave', amountCents: 500_000, payOn: '2026-12-10' })).toMatchObject({ ok: false, code: 'PAYMENT_TARGET_INVALID' });
    expect(checkPaymentTarget({ method: 'pix_chave', target: 'Fornecedor@Exemplo.test', amountCents: 500_000, payOn: '2026-12-10' }))
      .toEqual({ ok: true, normalized: 'fornecedor@exemplo.test', boletoDueDate: null });
    expect(checkPaymentTarget({ method: 'pix_chave', target: '11.222.333/0001-81', amountCents: 500_000, payOn: '2026-12-10' }))
      .toMatchObject({ ok: true, normalized: '11222333000181' });
  });

  it('forma desconhecida ou valor inválido → PAYMENT_TARGET_INVALID', () => {
    expect(checkPaymentTarget({ method: 'ted' as unknown as 'boleto', target: 'x', amountCents: 1, payOn: '2026-12-10' })).toMatchObject({ ok: false, code: 'PAYMENT_TARGET_INVALID' });
    expect(checkPaymentTarget({ method: 'pix_chave', target: 'fornecedor@exemplo.test', amountCents: 0, payOn: '2026-12-10' })).toMatchObject({ ok: false, code: 'PAYMENT_TARGET_INVALID' });
  });
});
