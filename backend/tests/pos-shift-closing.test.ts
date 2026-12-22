import { describe, expect, it } from 'vitest';

import { POS_SHIFT_CLOSING_METHODS } from '../api/src/pos/pos.schema.js';
import {
  SHIFT_CLOSING_METHODS,
  SHIFT_ERROR_CODES,
  ShiftError,
  approvalPreviewHash,
  availableCashCents,
  buildClosingLines,
  canonicalJson,
  closingPreviewHash,
  expectedByMethod,
  forceClosePreviewHash,
  requireReason,
  shiftRequestFingerprint,
} from '../api/src/pos/shifts/index.js';

import type { ClosingFacts, InformedLine } from '../api/src/pos/shifts/index.js';

/*
 * F5-D2 (ADR-0008 §2.3): fechamento puro, em centavos inteiros — esperado por forma (com troco, sangria, suprimento e
 * estornos do turno), linhas com diferença e justificativa, e os hashes das prévias.
 */
const base: ClosingFacts = {
  initialCents: 10000, paymentsByMethod: {}, changeCents: 0, suprimentoCents: 0, sangriaCents: 0, cashRefundCents: 0, refundsByMethod: {},
  salesCount: 0, lastSale: null, movementsCount: 0,
};

function errorOf(fn: () => unknown): ShiftError {
  try {
    fn();
  } catch (error) {
    if (error instanceof ShiftError) return error;
    throw error;
  }
  throw new Error('não lançou');
}

describe('F5-D2: esperado por forma (closing.ts)', () => {
  it('exemplo da ADR: inicial 10000; venda em dinheiro de 2550 com 3000 entregues e troco 450; Pix 1000; sangria 5000 → dinheiro 7550, Pix 1000', () => {
    const facts: ClosingFacts = { ...base, paymentsByMethod: { dinheiro: 3000, pix: 1000 }, changeCents: 450, sangriaCents: 5000 };
    expect(expectedByMethod(facts)).toEqual([{ method: 'dinheiro', expectedCents: 7550 }, { method: 'pix', expectedCents: 1000 }]);
    expect(availableCashCents(facts)).toBe(7550);
  });

  it('dinheiro sempre aparece (mesmo zerado); as outras formas só quando o esperado é diferente de zero, na ordem fixa', () => {
    expect(expectedByMethod({ ...base, initialCents: 0 })).toEqual([{ method: 'dinheiro', expectedCents: 0 }]);
    const facts: ClosingFacts = { ...base, paymentsByMethod: { link: 1, credito: 300, debito: 200, pix: 0 } };
    expect(expectedByMethod(facts).map((line) => line.method)).toEqual(['dinheiro', 'debito', 'credito', 'link']);
  });

  it('suprimento soma; devolução em dinheiro de cancelamento do turno subtrai; venda cancelada no próprio turno se anula nas duas parcelas', () => {
    const facts: ClosingFacts = {
      ...base, paymentsByMethod: { dinheiro: 2000, pix: 700 }, suprimentoCents: 500, cashRefundCents: 2000, refundsByMethod: { pix: 700 },
    };
    expect(expectedByMethod(facts)).toEqual([{ method: 'dinheiro', expectedCents: 10500 }]);
  });

  it('valor fora do inteiro seguro é recusado (nada de ponto flutuante)', () => {
    expect(() => expectedByMethod({ ...base, paymentsByMethod: { dinheiro: 0.1 } })).toThrow(/MONEY_NOT_SAFE_INTEGER/u);
  });

  it('as formas conferidas são as mesmas do CHECK da D1', () => {
    expect([...SHIFT_CLOSING_METHODS]).toEqual([...POS_SHIFT_CLOSING_METHODS]);
  });
});

describe('F5-D2: linhas do fechamento', () => {
  const expected = [{ method: 'dinheiro' as const, expectedCents: 7550 }, { method: 'pix' as const, expectedCents: 1000 }];

  it('tudo bate → fechado, diferença zero', () => {
    expect(buildClosingLines(expected, [{ method: 'pix', informedCents: 1000 }, { method: 'dinheiro', informedCents: 7550 }])).toEqual({
      status: 'fechado',
      lines: [
        { method: 'dinheiro', expectedCents: 7550, informedCents: 7550, differenceCents: 0, justification: null },
        { method: 'pix', expectedCents: 1000, informedCents: 1000, differenceCents: 0, justification: null },
      ],
    });
  });

  it('diferença sem justificativa → 422 POS_CLOSING_JUSTIFICATION_REQUIRED com as formas; com justificativa → divergente', () => {
    const error = errorOf(() => buildClosingLines(expected, [{ method: 'dinheiro', informedCents: 7500 }, { method: 'pix', informedCents: 1000, justification: 'curta' }]));
    expect(error).toMatchObject({ code: 'POS_CLOSING_JUSTIFICATION_REQUIRED', statusCode: 422, details: { methods: ['dinheiro'] } });
    const result = buildClosingLines(expected, [{ method: 'dinheiro', informedCents: 7500, justification: '  Faltou troco na gaveta  ' }, { method: 'pix', informedCents: 1000 }]);
    expect(result.status).toBe('divergente');
    expect(result.lines[0]).toEqual({ method: 'dinheiro', expectedCents: 7550, informedCents: 7500, differenceCents: -50, justification: 'Faltou troco na gaveta' });
  });

  it('forma com movimento sem contagem → 422 POS_CLOSING_LINES_INCOMPLETE (nada de contar como zero em silêncio)', () => {
    expect(errorOf(() => buildClosingLines(expected, [{ method: 'dinheiro', informedCents: 7550 }]))).toMatchObject({
      code: 'POS_CLOSING_LINES_INCOMPLETE', statusCode: 422, details: { methods: ['pix'] },
    });
  });

  it('forma informada sem movimento entra com esperado 0 (e a diferença pede justificativa)', () => {
    expect(errorOf(() => buildClosingLines(expected, [
      { method: 'dinheiro', informedCents: 7550 }, { method: 'pix', informedCents: 1000 }, { method: 'debito', informedCents: 300 },
    ]))).toMatchObject({ code: 'POS_CLOSING_JUSTIFICATION_REQUIRED', details: { methods: ['debito'] } });
  });

  it('forma repetida, desconhecida, negativa ou fracionada → 422 POS_SHIFT_INVALID', () => {
    for (const informed of [
      [{ method: 'dinheiro', informedCents: 1 }, { method: 'dinheiro', informedCents: 1 }],
      [{ method: 'cheque', informedCents: 1 }],
      [{ method: 'dinheiro', informedCents: -1 }],
      [{ method: 'dinheiro', informedCents: 10.5 }],
    ]) {
      expect(errorOf(() => buildClosingLines(expected, informed as unknown as InformedLine[]))).toMatchObject({ code: 'POS_SHIFT_INVALID', statusCode: 422 });
    }
  });
});

describe('F5-D2: hashes das prévias e da idempotência', () => {
  const input = {
    shiftId: '7d1f3f9e-0000-4000-8000-000000000001', version: 3, status: 'fechando' as const,
    lines: [{ method: 'dinheiro' as const, expectedCents: 7550 }], facts: { salesCount: 2, lastSale: { createdAt: '2026-12-13T10:00:00.000Z', id: 'v2' }, movementsCount: 1 },
  };

  it('previewHash muda com versão, estado, valor esperado, venda nova e movimento novo; é estável para o mesmo conteúdo', () => {
    const hash = closingPreviewHash(input);
    expect(hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(closingPreviewHash({ ...input })).toBe(hash);
    for (const changed of [
      { ...input, version: 4 },
      { ...input, status: 'aberto' as const },
      { ...input, lines: [{ method: 'dinheiro' as const, expectedCents: 7551 }] },
      { ...input, facts: { ...input.facts, salesCount: 3 } },
      { ...input, facts: { ...input.facts, lastSale: { createdAt: '2026-12-13T10:00:00.000Z', id: 'v3' } } },
      { ...input, facts: { ...input.facts, movementsCount: 2 } },
    ]) {
      expect(closingPreviewHash(changed)).not.toBe(hash);
    }
  });

  it('JSON canônico não depende da ordem das chaves', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: null } })).toBe('{"a":{"c":null,"d":[1,{"x":1,"y":2}]},"b":1}');
  });

  it('reabrir e aceitar divergência têm hashes diferentes para o mesmo turno; forçar inclui o que a guarda acusou (sem depender da ordem dos aparelhos)', () => {
    const approval = { shiftId: input.shiftId, version: 5, status: 'divergente' as const, closingSeq: 2 };
    expect(approvalPreviewHash('reabrir', approval)).not.toBe(approvalPreviewHash('aceitar_divergencia', approval));
    expect(approvalPreviewHash('reabrir', approval)).not.toBe(approvalPreviewHash('reabrir', { ...approval, closingSeq: 3 }));
    const deviceA = { deviceId: 'a', pendingCount: 2, lastHeartbeatAt: '2026-12-13T10:00:00.000Z', oldestSoldAt: null };
    const deviceB = { deviceId: 'b', pendingCount: 0, lastHeartbeatAt: null, oldestSoldAt: null };
    const closing = closingPreviewHash(input);
    expect(forceClosePreviewHash(closing, { allowed: false, devices: [deviceA, deviceB] })).toBe(forceClosePreviewHash(closing, { allowed: false, devices: [deviceB, deviceA] }));
    expect(forceClosePreviewHash(closing, { allowed: false, devices: [deviceA] })).not.toBe(forceClosePreviewHash(closing, { allowed: false, devices: [{ ...deviceA, pendingCount: 3 }] }));
    expect(forceClosePreviewHash(closing, { allowed: true, devices: [] })).not.toBe(closing);
  });

  it('impressão digital do pedido muda com a operação e com o conteúdo', () => {
    const sangria = shiftRequestFingerprint('sangria', { shiftId: 's', amountCents: 100, reason: 'Cofre' });
    expect(shiftRequestFingerprint('suprimento', { shiftId: 's', amountCents: 100, reason: 'Cofre' })).not.toBe(sangria);
    expect(shiftRequestFingerprint('sangria', { shiftId: 's', amountCents: 101, reason: 'Cofre' })).not.toBe(sangria);
    expect(shiftRequestFingerprint('sangria', { reason: 'Cofre', amountCents: 100, shiftId: 's' })).toBe(sangria);
  });

  it('motivo de aprovação: 10 a 500 caracteres depois de aparar', () => {
    expect(requireReason('  Recontagem pedida  ')).toBe('Recontagem pedida');
    for (const value of ['curto', '         x', 'a'.repeat(501), undefined, 42]) {
      expect(errorOf(() => requireReason(value))).toMatchObject({ code: 'POS_SHIFT_REASON_REQUIRED', statusCode: 422 });
    }
  });
});

describe('F5-D2: mensagens em português', () => {
  it('nenhuma mensagem de erro do turno usa palavras em inglês', () => {
    const forbidden = /\b(the|is|was|not|already|required|invalid)\b/iu;
    for (const code of SHIFT_ERROR_CODES) {
      const message = new ShiftError(code).message;
      expect(message, code).not.toMatch(forbidden);
      expect(message.length, code).toBeGreaterThan(20);
    }
  });
});
