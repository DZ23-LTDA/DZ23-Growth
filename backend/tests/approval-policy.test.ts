import { describe, expect, it } from 'vitest';

import {
  ApprovalPolicyError,
  DEFAULT_APPROVAL_POLICIES,
  batchItemsHash,
  requiredApprovalsFor,
  validateApprovalPolicies,
} from '../api/src/payments/batches/approval-policy.js';

/*
 * F3-E8: alçadas de aprovação do pagamento em lote.
 *   - padrão: até R$ 5.000,00 → 1 aprovação; acima → 2;
 *   - faixas sem sobreposição e sem buraco, de R$ 0,00 ao infinito; 1 a 3 aprovações;
 *   - faixa que faltar (só por dado corrompido) falha fechado: a maior exigência, nunca menos de 2;
 *   - o hash do lote muda com qualquer mudança de conta, data, item, valor, forma ou alvo.
 */
describe('F3-E8: alçadas', () => {
  it('padrão: R$ 5.000,00 exige 1; R$ 5.000,01 e R$ 8.000,00 exigem 2', () => {
    expect(requiredApprovalsFor(500_000, [])).toBe(1);
    expect(requiredApprovalsFor(500_001, [])).toBe(2);
    expect(requiredApprovalsFor(800_000, DEFAULT_APPROVAL_POLICIES)).toBe(2);
    expect(requiredApprovalsFor(1, DEFAULT_APPROVAL_POLICIES)).toBe(1);
  });

  it('faixas da empresa valem; buraco (dado corrompido) falha fechado com a maior exigência e no mínimo 2', () => {
    const policies = validateApprovalPolicies([
      { minCents: 0, maxCents: 100_000, requiredApprovals: 1 },
      { minCents: 100_001, maxCents: 1_000_000, requiredApprovals: 2 },
      { minCents: 1_000_001, maxCents: null, requiredApprovals: 3 },
    ]);
    expect(requiredApprovalsFor(100_000, policies)).toBe(1);
    expect(requiredApprovalsFor(100_001, policies)).toBe(2);
    expect(requiredApprovalsFor(9_000_000, policies)).toBe(3);
    const withGap = [{ minCents: 0, maxCents: 100, requiredApprovals: 1 }];
    expect(requiredApprovalsFor(500, withGap)).toBe(2);
  });

  it('recusa sobreposição, buraco, começo fora do zero, fim limitado e aprovações fora de 1..3', () => {
    const code = (input: unknown) => {
      try {
        validateApprovalPolicies(input);
        return 'ok';
      } catch (error) {
        return error instanceof ApprovalPolicyError ? error.code : 'outro';
      }
    };
    expect(code([{ minCents: 0, maxCents: 500, requiredApprovals: 1 }, { minCents: 500, maxCents: null, requiredApprovals: 2 }])).toBe('APPROVAL_POLICY_INVALID');
    expect(code([{ minCents: 0, maxCents: 500, requiredApprovals: 1 }, { minCents: 600, maxCents: null, requiredApprovals: 2 }])).toBe('APPROVAL_POLICY_INVALID');
    expect(code([{ minCents: 1, maxCents: null, requiredApprovals: 1 }])).toBe('APPROVAL_POLICY_INVALID');
    expect(code([{ minCents: 0, maxCents: 500, requiredApprovals: 1 }])).toBe('APPROVAL_POLICY_INVALID');
    expect(code([{ minCents: 0, maxCents: null, requiredApprovals: 4 }])).toBe('APPROVAL_POLICY_INVALID');
    expect(code([{ minCents: 0, maxCents: null, requiredApprovals: 0 }])).toBe('APPROVAL_POLICY_INVALID');
    expect(code([])).toBe('APPROVAL_POLICY_INVALID');
    expect(code([{ minCents: 0, maxCents: null, requiredApprovals: 1.5 }])).toBe('APPROVAL_POLICY_INVALID');
    // Fora de ordem é aceito e devolvido em ordem.
    expect(validateApprovalPolicies([{ minCents: 500_001, maxCents: null, requiredApprovals: 2 }, { minCents: 0, maxCents: 500_000, requiredApprovals: 1 }])
      .map((policy) => policy.minCents)).toEqual([0, 500_001]);
  });

  it('hash do lote: estável e muda com conta, data, item, valor, forma ou alvo', () => {
    const base = {
      bankAccountId: '11111111-1111-4111-8111-111111111111',
      scheduledFor: '2026-12-10',
      items: [
        { line: 1, installmentId: '22222222-2222-4222-8222-222222222222', amountCents: 300_000, method: 'boleto' as const, target: '34191790010104351004791020150008110010000300000' },
        { line: 2, installmentId: '33333333-3333-4333-8333-333333333333', amountCents: 500_000, method: 'pix_chave' as const, target: 'fornecedor@exemplo.test' },
      ],
    };
    const hash = batchItemsHash(base);
    expect(hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(batchItemsHash({ ...base, items: [...base.items].reverse() })).toBe(hash);
    expect(batchItemsHash({ ...base, bankAccountId: '44444444-4444-4444-8444-444444444444' })).not.toBe(hash);
    expect(batchItemsHash({ ...base, scheduledFor: '2026-12-11' })).not.toBe(hash);
    expect(batchItemsHash({ ...base, items: [base.items[0]!] })).not.toBe(hash);
    expect(batchItemsHash({ ...base, items: [{ ...base.items[0]!, amountCents: 300_001 }, base.items[1]!] })).not.toBe(hash);
    expect(batchItemsHash({ ...base, items: [base.items[0]!, { ...base.items[1]!, target: 'outro@exemplo.test' }] })).not.toBe(hash);
    expect(batchItemsHash({ ...base, items: [base.items[0]!, { ...base.items[1]!, method: 'boleto' }] })).not.toBe(hash);
  });
});
