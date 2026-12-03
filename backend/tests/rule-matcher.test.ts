import { describe, expect, it } from 'vitest';

import { learnMatchText, normalizeMatchText, ruleMatches, RuleCategorySuggester } from '../api/src/banking/reconciliation/index.js';

import type { BankTransactionView, ReconciliationRule } from '../api/src/banking/reconciliation/index.js';

/*
 * F3-D4: regras de conciliação aprendidas (texto normalizado contido na descrição, direção, faixa de
 * valor e conta). A regra nasce da descrição de uma linha conciliada ("TARIFA PACOTE 11/2027" →
 * "tarifa pacote") e serve também de sugestão de categoria ao lançar título (porta da B5).
 */
const account = '0b6f7f2e-2a51-4f4f-9c69-3d6c2f6a0a01';
const other = '0b6f7f2e-2a51-4f4f-9c69-3d6c2f6a0a02';
const category = '1c0d5a3e-7b1f-4a77-8f00-0f7d2c9e3b01';

function line(over: Partial<BankTransactionView> = {}): BankTransactionView {
  return {
    id: '2a0d5a3e-7b1f-4a77-8f00-0f7d2c9e3b99', bankAccountId: account, postedOn: '2027-03-10', amountCents: -1590,
    description: 'TARIFA PACOTE SERVIÇOS 03/2027', counterpartyName: null, counterpartyDocument: null, status: 'pendente', duplicateOf: null, twinId: null,
    ...over,
  };
}

function rule(over: Partial<ReconciliationRule> = {}): ReconciliationRule {
  return {
    id: '3a0d5a3e-7b1f-4a77-8f00-0f7d2c9e3b01', bankAccountId: null, matchText: 'tarifa pacote', direction: 'pagar', amountMinCents: null, amountMaxCents: null,
    partyId: null, categoryId: category, costCenterId: null, action: 'sugerir', hits: 0, active: true, createdFromReconciliationId: null,
    createdAt: '2027-03-10T12:00:00.000Z', updatedAt: '2027-03-10T12:00:00.000Z', createdBy: 'u', updatedBy: null,
    ...over,
  };
}

describe('F3-D4: regras de conciliação', () => {
  it('normaliza sem acento, sem maiúscula e sem pontuação (espaços simples)', () => {
    expect(normalizeMatchText('  Tarifa   PACOTE-Serviços/03 ')).toBe('tarifa pacote servicos 03');
  });

  it('aprende o texto da descrição sem números nem datas (até 60 caracteres)', () => {
    expect(learnMatchText('TARIFA PACOTE SERVIÇOS 03/2027')).toBe('tarifa pacote servicos');
    expect(learnMatchText('PIX RECEBIDO 12345678900 JOÃO DA SILVA')).toBe('pix recebido joao da silva');
    expect(() => learnMatchText('12/03 4455')).toThrow(/RECONCILIATION_RULE_TEXT_INVALID|curto/u);
  });

  it('casa texto contido (palavras inteiras), direção, faixa de valor e conta', () => {
    expect(ruleMatches(rule(), line())).toBe(true);
    expect(ruleMatches(rule({ matchText: 'tarifa pac' }), line())).toBe(false);
    expect(ruleMatches(rule({ direction: 'receber' }), line())).toBe(false);
    expect(ruleMatches(rule(), line({ amountCents: 1590 }))).toBe(false);
    expect(ruleMatches(rule({ amountMinCents: 1000, amountMaxCents: 2000 }), line())).toBe(true);
    expect(ruleMatches(rule({ amountMinCents: 1600 }), line())).toBe(false);
    expect(ruleMatches(rule({ amountMaxCents: 1500 }), line())).toBe(false);
    expect(ruleMatches(rule({ bankAccountId: account }), line())).toBe(true);
    expect(ruleMatches(rule({ bankAccountId: other }), line())).toBe(false);
    expect(ruleMatches(rule({ active: false }), line())).toBe(false);
    // O nome da contraparte também conta.
    expect(ruleMatches(rule({ matchText: 'energia sul' }), line({ description: 'PAGAMENTO BOLETO', counterpartyName: 'Energia Sul S/A' }))).toBe(true);
  });

  it('sugestão de categoria (porta da B5): a regra ativa que casa com a descrição, a mais usada primeiro; nenhuma → null', async () => {
    const rules = [rule({ id: '3a0d5a3e-7b1f-4a77-8f00-0f7d2c9e3b02', hits: 1, categoryId: other }), rule({ hits: 7 })];
    const suggester = new RuleCategorySuggester<string>({ listRules: async () => rules });
    const scope = { tenantId: 't', companyId: 'c' };
    expect(await suggester.categoryFor('tx', scope, { direction: 'pagar', description: 'Tarifa pacote serviços de março' })).toBe(category);
    expect(await suggester.categoryFor('tx', scope, { direction: 'receber', description: 'Tarifa pacote serviços' })).toBeNull();
    expect(await suggester.categoryFor('tx', scope, { direction: 'pagar', description: 'Aluguel' })).toBeNull();
  });
});
