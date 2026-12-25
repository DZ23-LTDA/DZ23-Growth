import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { describeFields, fieldProblems, sentFields, unmeasuredField } from '../api/src/function-catalog/action-fields.js';
import { ACTION_CARDS } from '../api/src/function-catalog/index.js';
import { BAIXAR, CADASTRAR, CONVERTER, FICHAS } from './helpers/f7-fichas-acao.js';

import type { ActionField, FunctionCard } from '../api/src/function-catalog/types.js';

/*
 * F7-FIX-K4 (achado 1), o vigia: a pessoa confirma vendo tudo o que a rota vai receber. Vale para cada ficha de ação, as publicadas e as da prova.
 */
const cards = [...FICHAS.values(), ...ACTION_CARDS];

describe('F7-FIX-K4: nenhum campo aceito pela rota fica fora do resumo', () => {
  it.each(cards.map((card) => [card.key, card] as const))('%s: declara todos; esquecer qualquer um deles derruba a ficha', (_key, card) => {
    expect(fieldProblems(card)).toEqual([]);
    const names = Object.keys(card.fields ?? {});
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      const { [name]: _forgotten, ...fields } = card.fields!;
      expect(fieldProblems({ ...card, fields }).join(' '), name).toContain(`o campo ${name} é aceito pela rota`);
    }
  });

  it('campo novo na rota da tela derruba a ficha antiga, mesmo dentro de uma lista', () => {
    const body = z.object({ installments: z.array(z.object({ amountCents: z.number().int(), feeCents: z.number().int().optional() })) });
    const card = { ...CONVERTER, input: { params: CONVERTER.input.params!, body }, fields: { 'installments[].amountCents': { label: 'Valor', as: 'centavos' } } } as FunctionCard;
    expect(fieldProblems(card)).toEqual(['o campo installments[].feeCents é aceito pela rota e não está em fields: a pessoa confirmaria sem ver.']);
  });

  it('declarar errado também derruba: dinheiro como texto, sim ou não como texto, dinheiro só do servidor, campo que não existe e registro sem dono', () => {
    const wrong = (card: FunctionCard, name: string, field: ActionField | 'servidor') => fieldProblems({ ...card, fields: { ...card.fields, [name]: field } }).join(' ');
    expect(wrong(BAIXAR, 'interestCents', { label: 'Juros', as: 'texto' })).toContain('é dinheiro');
    expect(wrong(BAIXAR, 'interestCents', 'servidor')).toContain('não pode ser só do servidor');
    expect(wrong(CONVERTER, 'overrideCreditLimit', { label: 'Passar do limite', as: 'texto' })).toContain('sim ou não');
    expect(wrong(CONVERTER, 'issueDate', 'servidor')).toContain('o servidor não o preenche');
    expect(wrong(CONVERTER, 'inventado', { label: 'X', as: 'texto' })).toContain('que a rota não aceita');
    expect(wrong(CADASTRAR, 'creditLimitCents', { label: 'Limite de crédito', as: 'centavos' })).toContain('não tem valor');
    const { records: _records, ...blind } = BAIXAR;
    expect(fieldProblems(blind).join(' ')).toContain('a ficha não diz qual (records)');
  });

  it('o texto mostra cada campo enviado, na ordem da ficha e não na de quem mandou; lista vazia aparece', () => {
    const text = (body: object) => describeFields(sentFields(CONVERTER, { params: { id: 'x' }, body }).sent, new Map());
    const parts = { number: 1, dueDate: '2027-03-15', amountCents: 123_456, method: 'pix' };
    const one = text({ to: 'venda', overrideCreditLimit: false, installments: [parts, { ...parts, number: 2 }] });
    expect(one).toBe('Transformar em: "venda"; Passar do limite de crédito: não; Número da parcela 1: "1"; Vencimento da parcela 1: 15/03/2027; Valor da parcela 1: R$ 1.234,56; Forma de pagamento da parcela 1: "pix"; '
      + 'Número da parcela 2: "2"; Vencimento da parcela 2: 15/03/2027; Valor da parcela 2: R$ 1.234,56; Forma de pagamento da parcela 2: "pix"');
    expect(text({ installments: [{ method: 'pix', amountCents: 123_456, dueDate: '2027-03-15', number: 1 }, { method: 'pix', number: 2, dueDate: '2027-03-15', amountCents: 123_456 }], overrideCreditLimit: false, to: 'venda' })).toBe(one);
    expect(text({ to: 'venda', installments: [] })).toContain(': vazio');
    expect(sentFields(CONVERTER, { body: { to: 'venda', escondido: 1 } }).undeclared).toBe('escondido');
    expect(text({ to: 'venda', installments: Array.from({ length: 60 }, () => parts) })).toBeNull();
  });

  it('dinheiro enviado que não muda o valor da ação é apontado', () => {
    const input = { params: { id: 'x' }, body: { paidOn: '2026-12-15', interestCents: 5_000_000 } };
    const { sent } = sentFields(BAIXAR, input);
    expect(unmeasuredField(BAIXAR, input, sent, () => 10_000)).toBe('interestCents');
    expect(unmeasuredField(BAIXAR, input, sent, ({ body }) => 10_000 + (body as { interestCents: number }).interestCents)).toBeUndefined();
  });
});
