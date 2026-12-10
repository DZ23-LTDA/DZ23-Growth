import { describe, expect, it } from 'vitest';

import { shiftBankingDays, suggest } from '../api/src/banking/reconciliation/index.js';

import type {
  BankTransactionView,
  Candidates,
  InstallmentCandidate,
  ReconciliationRule,
  SettlementCandidate,
} from '../api/src/banking/reconciliation/index.js';

/*
 * F3-D4: motor de sugestões (função pura). Ordem das regras do plano:
 *   (1) baixa que JÁ existe (cobrança paga pelo aviso, baixa manual, PDV) na mesma conta, mesmo valor, data
 *       ±3 dias úteis → `baixa_existente` e NADA de baixa nova para esse dinheiro (risco nº 1);
 *   (2) regra aprendida → `titulo_novo_por_regra`;
 *   (3) parcela aberta da mesma direção com o valor em aberto (ou o devido com juros na data), CPF/CNPJ da
 *       contraparte (+30), vencimento perto, texto parecido → `baixa_nova`;
 *   (4) até 5 parcelas da mesma pessoa somando o valor → `baixa_multipla`;
 *   (5) linha de sinal oposto e mesmo valor no mesmo dia em outra conta → `transferencia`.
 */
const accountX = '0b6f7f2e-2a51-4f4f-9c69-3d6c2f6a0a01';
const accountY = '0b6f7f2e-2a51-4f4f-9c69-3d6c2f6a0a02';
const party = '5c0d5a3e-7b1f-4a77-8f00-0f7d2c9e3b01';
const otherParty = '5c0d5a3e-7b1f-4a77-8f00-0f7d2c9e3b02';
const category = '1c0d5a3e-7b1f-4a77-8f00-0f7d2c9e3b01';
const id = (n: number) => `9a0d5a3e-7b1f-4a77-8f00-${String(n).padStart(12, '0')}`;

function line(over: Partial<BankTransactionView> = {}): BankTransactionView {
  return {
    id: id(1), bankAccountId: accountX, postedOn: '2027-03-11', amountCents: 40_827, description: 'PIX RECEBIDO ACME LTDA',
    counterpartyName: 'ACME LTDA', counterpartyDocument: '12345678000190', status: 'pendente', duplicateOf: null, twinId: null, ...over,
  };
}

function settlement(over: Partial<SettlementCandidate> = {}): SettlementCandidate {
  return {
    settlementId: id(100), installmentId: id(200), documentId: id(300), direction: 'receber', bankAccountId: accountX, paidOn: '2027-03-10',
    totalCents: 40_827, source: 'cobranca', partyId: party, description: 'Mensalidade março', ownerId: 'u', expectedBankAccountId: null, costCenterIds: [null],
    ...over,
  };
}

function installment(over: Partial<InstallmentCandidate> = {}): InstallmentCandidate {
  return {
    installmentId: id(201), documentId: id(301), direction: 'receber', partyId: party, partyDocument: '12345678000190', partyName: 'Acme Ltda',
    description: 'Mensalidade março', documentNumber: null, dueDate: '2027-03-10', amountCents: 40_827, paidCents: 0, openCents: 40_827,
    discountCents: 0, discountUntil: null, fineBp: 200, interestMonthlyBp: 100, ownerId: 'u', expectedBankAccountId: null, costCenterIds: [null], ...over,
  };
}

function rule(over: Partial<ReconciliationRule> = {}): ReconciliationRule {
  return {
    id: id(400), bankAccountId: null, matchText: 'tarifa pacote', direction: 'pagar', amountMinCents: null, amountMaxCents: null, partyId: null,
    categoryId: category, costCenterId: null, action: 'sugerir', hits: 0, active: true, createdFromReconciliationId: null,
    createdAt: '2027-03-01T00:00:00.000Z', updatedAt: '2027-03-01T00:00:00.000Z', createdBy: 'u', updatedBy: null, ...over,
  };
}

const empty = (): Candidates => ({ settlements: [], installments: [], transfers: [] });

describe('F3-D4: motor de conciliação', () => {
  it('dias úteis: ±3 pulando fim de semana e feriado bancário', () => {
    expect(shiftBankingDays('2027-03-12', 3)).toBe('2027-03-17'); // sexta + 3 úteis
    expect(shiftBankingDays('2027-03-15', -3)).toBe('2027-03-10'); // segunda − 3 úteis
  });

  it('(1) linha depois da baixa do aviso: só baixa_existente (confiança ≥ 90), nunca baixa nova para o mesmo dinheiro', () => {
    const result = suggest(line(), { ...empty(), settlements: [settlement()], installments: [installment()] }, []);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ kind: 'baixa_existente', settlementIds: [id(100)] });
    expect(result[0]!.confidence).toBeGreaterThanOrEqual(90);
    expect(result[0]!.reasons.join(' ')).toMatch(/já baixad/iu);
  });

  it('(1) baixa fora da janela de 3 dias úteis, de outra direção ou outro valor não conta como existente', () => {
    const far = suggest(line({ postedOn: '2027-03-17' }), { ...empty(), settlements: [settlement({ paidOn: '2027-03-10' })] }, []);
    expect(far.some((item) => item.kind === 'baixa_existente')).toBe(false);
    const near = suggest(line({ postedOn: '2027-03-15' }), { ...empty(), settlements: [settlement({ paidOn: '2027-03-10' })] }, []);
    expect(near[0]?.kind).toBe('baixa_existente');
    expect(suggest(line({ amountCents: -40_827 }), { ...empty(), settlements: [settlement()] }, [])).toEqual([]);
    expect(suggest(line(), { ...empty(), settlements: [settlement({ totalCents: 40_826 })] }, [])).toEqual([]);
  });

  it('(3) parcela com o mesmo valor e o CPF/CNPJ da contraparte → baixa_nova (≥ 90) com o principal = aberto', () => {
    const [first] = suggest(line({ postedOn: '2027-03-10' }), { ...empty(), installments: [installment()] }, []);
    expect(first).toMatchObject({ kind: 'baixa_nova', installments: [{ installmentId: id(201), principalCents: 40_827, fineCents: 0, interestCents: 0, discountCents: 0 }] });
    expect(first!.confidence).toBeGreaterThanOrEqual(90);
    // Sem o documento da contraparte, a confiança cai (o +30 do CPF/CNPJ).
    const [weak] = suggest(line({ postedOn: '2027-03-10', counterpartyDocument: null }), { ...empty(), installments: [installment()] }, []);
    expect(weak!.confidence).toBeLessThan(first!.confidence - 20);
  });

  it('(3) pago com atraso: o valor devido com multa e juros na data casa e a sugestão traz a multa e os juros', () => {
    // 40000 vencida em 10/03, paga em 12/04: multa 2% = 800, juros 1% a.m. pro rata (33 dias).
    const open = installment({ amountCents: 40_000, openCents: 40_000, dueDate: '2027-03-10' });
    const late = suggest(line({ postedOn: '2027-04-12', amountCents: 41_240 }), { ...empty(), installments: [open] }, []);
    expect(late[0]).toMatchObject({ kind: 'baixa_nova', installments: [{ principalCents: 40_000, fineCents: 800 }] });
    const item = late[0]!.installments![0]!;
    expect(item.principalCents + item.fineCents + item.interestCents - item.discountCents).toBe(41_240);
  });

  it('(4) duas parcelas de 20000 da mesma pessoa e linha de 40000 → baixa_multipla com as duas', () => {
    const parts = [installment({ installmentId: id(210), amountCents: 20_000, openCents: 20_000, dueDate: '2027-03-05' }),
      installment({ installmentId: id(211), amountCents: 20_000, openCents: 20_000, dueDate: '2027-03-12' }),
      installment({ installmentId: id(212), partyId: otherParty, partyDocument: null, amountCents: 20_000, openCents: 20_000 })];
    const result = suggest(line({ amountCents: 40_000 }), { ...empty(), installments: parts }, []);
    const multiple = result.find((item) => item.kind === 'baixa_multipla');
    expect(multiple?.installments?.map((item) => item.installmentId).sort()).toEqual([id(210), id(211)]);
    expect(multiple?.installments?.every((item) => item.principalCents === 20_000)).toBe(true);
  });

  it('(5) linha de sinal oposto e mesmo valor no mesmo dia em outra conta → transferencia', () => {
    const result = suggest(line({ amountCents: -50_000, description: 'TED ENVIADA' }),
      { ...empty(), transfers: [{ transactionId: id(7), bankAccountId: accountY, postedOn: '2027-03-11', amountCents: 50_000, description: 'TED RECEBIDA' }] }, []);
    expect(result[0]).toMatchObject({ kind: 'transferencia', counterpartTransactionId: id(7) });
  });

  it('(2) regra aprendida → titulo_novo_por_regra com a categoria, a pessoa e o centro da regra', () => {
    const result = suggest(line({ amountCents: -1590, description: 'TARIFA PACOTE SERVIÇOS', counterpartyName: null, counterpartyDocument: null }), empty(), [rule({ partyId: party })]);
    expect(result[0]).toMatchObject({ kind: 'titulo_novo_por_regra', ruleId: id(400), proposedDocument: { direction: 'pagar', categoryId: category, partyId: party } });
    expect(suggest(line({ amountCents: -1590, description: 'ALUGUEL' }), empty(), [rule()])).toEqual([]);
  });

  it('linha da irmã (arquivo × Open Finance) já conciliada: só a sugestão de duplicata, nada que baixe de novo', () => {
    const result = suggest(line({ twinId: id(2), duplicateOf: id(2) }), { ...empty(), installments: [installment()], twin: { id: id(2), reconciled: true } }, []);
    expect(result).toEqual([expect.objectContaining({ kind: 'duplicata', counterpartTransactionId: id(2) })]);
  });

  it('ordem: maior confiança primeiro; empates na ordem das regras do plano', () => {
    const result = suggest(line({ postedOn: '2027-03-10' }), {
      ...empty(),
      installments: [installment(), installment({ installmentId: id(202), partyId: otherParty, partyDocument: null, dueDate: '2027-05-30' })],
    }, []);
    expect(result.map((item) => item.installments?.[0]?.installmentId)).toEqual([id(201), id(202)]);
    expect(result[0]!.confidence).toBeGreaterThan(result[1]!.confidence);
  });
});
