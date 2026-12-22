import { describe, expect, it } from 'vitest';

import { MATCH_REASONS, buildCandidates, expectedParcelCents, matchLine, pairKey, parcelKey } from '../api/src/card-reconciliation/index.js';

import type { AcquirerLineRow, CardPaymentCandidate } from '../api/src/card-reconciliation/index.js';

/*
 * F5-D5: casamento determinístico (função pura). (1) NSU + autorização; (2) valor + data + bandeira com UMA candidata;
 * (3) sem par. Taxa contra a contratada, parcelado com vencimento por parcela, cancelamento e chargeback, e o 1 centavo da
 * rota antiga do PDV tratado como a ADR-0008 §9 manda (conciliado, não divergente).
 */
const FEES = { debito: { VISA: 13_900, '*': 15_000 }, credito: { '*': 29_900 }, credito_parcelado: { '*': 34_900 } };
const SALE = (n: number) => `5a1e0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NONE = { taken: new Set<string>(), excluded: new Set<string>(), feeConfig: FEES };

const line = (overrides: Partial<AcquirerLineRow> = {}): AcquirerLineRow => ({
  id: '11110000-0000-4000-8000-000000000001', fileId: '22220000-0000-4000-8000-000000000001', lineNumber: 2, kind: 'venda', acquirerDocument: '12ABC345SINT20',
  merchantCode: 'EC-SINTETICO-01', saleDate: '2026-12-10', nsu: '000111', authorizationCode: 'A11111', brand: 'VISA', method: 'debito', installmentNumber: 1,
  installmentsTotal: 1, grossCents: 10_000, mdrFeeCents: 139, advanceFeeCents: 0, netCents: 9_861, expectedDate: '2026-12-11', paidDate: null, cardLast4: '1111', ...overrides,
});
const payment = (overrides: Partial<CardPaymentCandidate> = {}): CardPaymentCandidate => ({
  saleId: SALE(1), paymentIndex: 0, businessUnitId: null, saleDate: '2026-12-10', method: 'debito', installments: 1, amountCents: 10_000, saleStatus: 'concluida',
  legacy: false, cardTransactionId: '33330000-0000-4000-8000-000000000001', nsu: '000111', authorizationCode: 'A11111', brand: 'VISA', ...overrides,
});
const noTef = (overrides: Partial<CardPaymentCandidate> = {}) => payment({ cardTransactionId: null, nsu: null, authorizationCode: null, brand: null, ...overrides });

describe('F5-D5: casamento das linhas do adquirente', () => {
  it('casa por NSU e autorização (maiúsculas/minúsculas iguais), mesmo havendo outra venda de mesmo valor e dia', () => {
    const decision = matchLine(line({ nsu: '000111', authorizationCode: 'a11111' }), [noTef({ saleId: SALE(2) }), payment()], NONE);
    expect(decision).toMatchObject({ rule: 'nsu_autorizacao', state: 'conciliado', confidence: 100, reasons: [], differenceCents: 0, expectedGrossCents: 10_000,
      contractedFeeCents: 139, feeDifferenceCents: 0, legacyRounding: false });
    expect(decision.candidate?.saleId).toBe(SALE(1));
    // Dia diferente no casamento por NSU: casa, com o motivo e menos confiança.
    expect(matchLine(line({ saleDate: '2026-12-09' }), [payment()], NONE)).toMatchObject({ rule: 'nsu_autorizacao', confidence: 90, reasons: ['data_diferente'] });
  });

  it('casa por valor e data só quando há UMA candidata; duas → sem par (ambígua); nenhuma → sem par', () => {
    const withoutTef = line({ nsu: '000333', authorizationCode: 'C33333' });
    expect(matchLine(withoutTef, [noTef()], NONE)).toMatchObject({ rule: 'valor_data', state: 'conciliado', confidence: 80 });
    expect(matchLine(withoutTef, [noTef(), noTef({ saleId: SALE(2) })], NONE)).toMatchObject({ rule: 'sem_par', state: 'sem_par', reasons: ['ambigua'], candidate: null });
    expect(matchLine(withoutTef, [noTef({ saleDate: '2026-12-11' })], NONE)).toMatchObject({ state: 'sem_par', reasons: ['nenhuma_venda'] });
    expect(matchLine(withoutTef, [noTef({ method: 'credito' })], NONE).state).toBe('sem_par');
    expect(matchLine(withoutTef, [noTef({ amountCents: 10_001 })], NONE).state).toBe('sem_par');
    // Bandeira do TEF diferente não casa por valor; pagamento com NSU de OUTRA cobrança também não.
    expect(matchLine(withoutTef, [payment({ nsu: '000999', authorizationCode: 'Z' })], NONE).state).toBe('sem_par');
    // A ordem dos candidatos não muda nada.
    const candidates = [noTef({ saleId: SALE(3), amountCents: 5_000 }), noTef(), noTef({ saleId: SALE(4), saleDate: '2026-12-11' })];
    expect(matchLine(withoutTef, candidates, NONE).candidate?.saleId).toBe(matchLine(withoutTef, [...candidates].reverse(), NONE).candidate?.saleId);
  });

  it('parcela tomada por outra linha e par desfeito antes não casam de novo', () => {
    const taken = new Set([parcelKey(SALE(1), 0, 'venda', 1)]);
    expect(matchLine(line(), [payment()], { ...NONE, taken }).state).toBe('sem_par');
    // A mesma parcela para OUTRO tipo (liquidação) continua livre.
    expect(matchLine(line({ kind: 'liquidacao', paidDate: '2026-12-11' }), [payment()], { ...NONE, taken }).state).toBe('conciliado');
    expect(matchLine(line(), [payment()], { ...NONE, excluded: new Set([pairKey(SALE(1), 0)]) }).state).toBe('sem_par');
  });

  it('parcelado: cada parcela com o seu valor (centavos que sobram na 1ª) e o mesmo par; taxa de parcelado comparada por parcela', () => {
    expect([1, 2, 3].map((n) => expectedParcelCents(10_001, 3, n))).toEqual([3_335, 3_333, 3_333]);
    expect(expectedParcelCents(10_001, 3, 4)).toBeNull();
    const credit = payment({ method: 'credito', installments: 3, amountCents: 10_001, nsu: '000222', authorizationCode: 'B22222', brand: 'MASTERCARD' });
    const parcels = [[1, 3_335, 116, 3_219], [2, 3_333, 116, 3_217], [3, 3_333, 116, 3_217]] as const;
    const taken = new Set<string>();
    for (const [n, gross, mdr, net] of parcels) {
      const parcel = line({ nsu: '000222', authorizationCode: 'B22222', brand: 'MASTERCARD', method: 'credito', installmentNumber: n, installmentsTotal: 3,
        grossCents: gross, mdrFeeCents: mdr, netCents: net, expectedDate: `2027-0${n}-09` });
      const decision = matchLine(parcel, [credit], { ...NONE, taken });
      expect(decision, `parcela ${n}`).toMatchObject({ state: 'conciliado', expectedGrossCents: gross, contractedFeeCents: 116, feeDifferenceCents: 0 });
      taken.add(parcelKey(SALE(1), 0, 'venda', n));
    }
    // Parcela com valor errado (1 centavo a mais na 2ª, venda v2): divergente com a diferença.
    expect(matchLine(line({ nsu: '000222', authorizationCode: 'B22222', brand: 'MASTERCARD', method: 'credito', installmentNumber: 2, installmentsTotal: 3, grossCents: 3_334,
      mdrFeeCents: 116, netCents: 3_218 }), [credit], NONE)).toMatchObject({ state: 'divergente', reasons: ['valor_diferente'], differenceCents: 1 });
  });

  it('FIX-O5 D-21: casamento por NSU confere o parcelamento do PDV — PDV 1× e adquirente 3× com o mesmo NSU → divergente (parcelamento_diferente)', () => {
    const single = payment({ method: 'credito', installments: 1, amountCents: 30_000, nsu: 'N', authorizationCode: 'A', brand: 'VISA' });
    const parcel = (n: number) => line({ nsu: 'N', authorizationCode: 'A', method: 'credito', installmentNumber: n, installmentsTotal: 3, grossCents: 10_000, mdrFeeCents: 0,
      netCents: 10_000 });
    const taken = new Set<string>();
    for (const n of [1, 2, 3]) {
      const decision = matchLine(parcel(n), [single], { ...NONE, taken, feeConfig: null });
      expect(decision, `parcela ${n}`).toMatchObject({ rule: 'nsu_autorizacao', state: 'divergente' });
      expect(decision.reasons, `parcela ${n}`).toContain('parcelamento_diferente');
      taken.add(parcelKey(SALE(1), 0, 'venda', n));
    }
    // O mesmo parcelamento nos dois lados continua conciliado (sem o motivo).
    const credit = payment({ method: 'credito', installments: 3, amountCents: 30_000, nsu: 'N', authorizationCode: 'A' });
    const same = matchLine(parcel(1), [credit], { ...NONE, feeConfig: null });
    expect(same).toMatchObject({ state: 'conciliado', reasons: [] });
    // O motivo é do código e do CHECK da migração (f5-conciliacao-cartoes-migration.test.ts confere cada MATCH_REASONS no SQL).
    expect(MATCH_REASONS).toContain('parcelamento_diferente');
  });

  it('taxa acima da contratada vira divergente com a diferença; abaixo só informa; sem configuração não compara', () => {
    const above = matchLine(line({ grossCents: 20_000, mdrFeeCents: 500, netCents: 19_500 }), [payment({ amountCents: 20_000 })], NONE);
    expect(above).toMatchObject({ state: 'divergente', reasons: ['taxa_acima_contratada'], contractedFeeCents: 278, feeDifferenceCents: 222 });
    expect(matchLine(line({ mdrFeeCents: 100, netCents: 9_900 }), [payment()], NONE)).toMatchObject({ state: 'conciliado', reasons: ['taxa_abaixo_contratada'], feeDifferenceCents: -39 });
    expect(matchLine(line({ mdrFeeCents: 900, netCents: 9_100 }), [payment()], { ...NONE, feeConfig: null }))
      .toMatchObject({ state: 'conciliado', reasons: [], contractedFeeCents: null, feeDifferenceCents: null });
    // NBR 5891 na taxa contratada (meio-par): 15 × 10 % = 1,5 → 2; 5 × 10 % = 0,5 → 0.
    const tenPercent = { ...NONE, feeConfig: { credito: { '*': 100_000 } } };
    expect(matchLine(line({ method: 'credito', grossCents: 15, mdrFeeCents: 2, netCents: 13, brand: 'ELO' }),
      [payment({ method: 'credito', amountCents: 15, brand: 'ELO' })], tenPercent)).toMatchObject({ contractedFeeCents: 2, feeDifferenceCents: 0 });
    expect(matchLine(line({ method: 'credito', grossCents: 5, mdrFeeCents: 0, netCents: 5, brand: 'ELO' }),
      [payment({ method: 'credito', amountCents: 5, brand: 'ELO' })], tenPercent)).toMatchObject({ contractedFeeCents: 0, feeDifferenceCents: 0 });
  });

  it('1 centavo da ROTA ANTIGA do PDV (ADR-0008 §9): conciliado com o motivo; em venda v2 ou 2 centavos é divergente', () => {
    const legacy = noTef({ legacy: true, method: 'credito', amountCents: 5_260 });
    const acquirer = line({ nsu: '000333', authorizationCode: 'C33333', brand: 'ELO', method: 'credito', grossCents: 5_261, mdrFeeCents: 157, netCents: 5_104 });
    expect(matchLine(acquirer, [legacy], NONE)).toMatchObject({ rule: 'valor_data', state: 'conciliado', reasons: ['arredondamento_rota_antiga'], differenceCents: 1,
      legacyRounding: true, expectedGrossCents: 5_260 });
    expect(matchLine({ ...acquirer, grossCents: 5_259, netCents: 5_102 }, [legacy], NONE)).toMatchObject({ state: 'conciliado', differenceCents: -1, legacyRounding: true });
    // Venda v2: 1 centavo não fecha por valor (sem par) e, por NSU, é divergência.
    expect(matchLine(acquirer, [{ ...legacy, legacy: false }], NONE).state).toBe('sem_par');
    expect(matchLine(line({ grossCents: 10_001, netCents: 9_862 }), [payment()], NONE)).toMatchObject({ state: 'divergente', reasons: ['valor_diferente'] });
    // Rota antiga com 2 centavos: não casa por valor.
    expect(matchLine({ ...acquirer, grossCents: 5_262, netCents: 5_105 }, [legacy], NONE).state).toBe('sem_par');
  });

  it('cancelamento e chargeback: cancelada no PDV concilia; ativa no PDV diverge; chargeback sempre diverge; venda cancelada no PDV diverge', () => {
    const cancel = line({ kind: 'cancelamento', grossCents: 10_000, mdrFeeCents: 0, netCents: 10_000, expectedDate: null, paidDate: '2026-12-11' });
    expect(matchLine(cancel, [payment({ saleStatus: 'cancelada' })], NONE)).toMatchObject({ state: 'conciliado', reasons: [] });
    expect(matchLine(cancel, [payment()], NONE)).toMatchObject({ state: 'divergente', reasons: ['cancelado_no_adquirente'] });
    expect(matchLine({ ...cancel, kind: 'chargeback' }, [payment()], NONE)).toMatchObject({ state: 'divergente', reasons: ['chargeback'] });
    expect(matchLine(line(), [payment({ saleStatus: 'cancelada' })], NONE)).toMatchObject({ state: 'divergente', reasons: ['venda_cancelada_no_pdv'] });
    expect(matchLine(line({ kind: 'liquidacao', paidDate: '2026-12-11', netCents: 10_001, mdrFeeCents: 0, grossCents: 10_001 }), [payment()], { ...NONE, feeConfig: null }))
      .toMatchObject({ state: 'divergente', reasons: ['valor_diferente', 'liquido_acima_do_registrado'] });
  });

  it('candidatos: a cobrança aprovada da maquininha vai para o pagamento de mesma forma e valor; o dia da venda é o do fuso da empresa', () => {
    const rows = [
      { saleId: SALE(1), paymentIndex: 0, businessUnitId: null, createdAt: '2026-12-11T02:30:00.000Z', status: 'concluida' as const, method: 'debito' as const, installments: 1,
        amountCents: 4_000, legacy: false },
      { saleId: SALE(1), paymentIndex: 2, businessUnitId: null, createdAt: '2026-12-11T02:30:00.000Z', status: 'concluida' as const, method: 'credito' as const, installments: 2,
        amountCents: 6_000, legacy: false },
    ];
    const tef = [{ id: '44440000-0000-4000-8000-000000000001', saleId: SALE(1), method: 'credito' as const, amountCents: 6_000, nsu: '777', authorizationCode: 'X1', brand: 'ELO' }];
    const candidates = buildCandidates(rows, tef, 'America/Sao_Paulo');
    expect(candidates.map((candidate) => [candidate.paymentIndex, candidate.saleDate, candidate.nsu])).toEqual([[0, '2026-12-10', null], [2, '2026-12-10', '777']]);
  });
});
