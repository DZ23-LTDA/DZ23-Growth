import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { describeFields, fieldProblems, sentFields, unmeasuredField } from '../api/src/function-catalog/action-fields.js';
import { ACTION_CARDS } from '../api/src/function-catalog/index.js';
import { BAIXAR, CADASTRAR, CONVERTER, FICHAS, PAGAR } from './helpers/f7-fichas-acao.js';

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
    expect(wrong(BAIXAR, 'paidOn', 'servidor')).toContain('o servidor não o preenche');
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

describe('F7-LOTE-IA: a versão lida do registro é do servidor', () => {
  it.each(['version', 'adjustmentVersion', 'expectedVersion', 'expectedRowVersion'])('%s: mostrar à pessoa, deixar para a IA ou não preencher derruba a ficha', (name) => {
    const body = z.strictObject({ [name]: z.string().optional(), notes: z.string() });
    const card = (field: ActionField | 'servidor', fromBefore?: FunctionCard['fromBefore']) => ({ ...CONVERTER, input: { params: CONVERTER.input.params!, body }, fields: { [name]: field, notes: { label: 'Observação', as: 'texto' } }, fromBefore }) as FunctionCard;
    const problem = [`o campo ${name} é a versão lida do registro: declare como servidor e preencha com a da prévia (fromBefore).`];
    expect(fieldProblems(card({ label: 'Versão', as: 'texto' }, () => ({})))).toEqual(problem);
    expect(fieldProblems(card('servidor'))).toEqual(problem);
    expect(fieldProblems(card('servidor', () => ({})))).toEqual([]);
  });
});

/* F7-FIX-K4B: o que a segunda revisão fez passar. */
describe('F7-FIX-K4B: a ficha errada é recusada', () => {
  const without = (card: FunctionCard, ...names: (keyof FunctionCard)[]): FunctionCard => Object.fromEntries(Object.entries(card).filter(([name]) => !names.includes(name as keyof FunctionCard))) as unknown as FunctionCard;
  const problems = (card: FunctionCard) => fieldProblems(card).join(' ');

  it('N1: toda ação diz o registro que muda, ou diz que só cria e por quê', () => {
    expect(problems(without(CADASTRAR, 'createsOnly'))).toContain('a ficha não diz qual (records)');
    expect(problems({ ...CADASTRAR, createsOnly: ' ' })).toContain('createsOnly');
    expect(problems({ ...CONVERTER, createsOnly: 'não muda nada' })).toContain('createsOnly');
    // O endereço fala de um registro que existe: não é "só cria", mesmo que a prévia não leia nada.
    expect(problems({ ...without(PAGAR, 'records'), createsOnly: 'não muda nada' })).toContain('createsOnly');
    expect(problems({ ...CONVERTER, alsoUpdates: [{ table: 'fin_documents', of: 'sales_documents', column: 'origin_ref', why: ' ' }] })).toContain('alsoUpdates');
    expect(problems({ ...CADASTRAR, alsoUpdates: [{ table: 'fin_documents', of: 'sales_documents', column: 'origin_ref', why: 'prova' }] })).toContain('não tem records');
  });

  it('F7-FIX-K4C: sendsOut vazio reprova, e as palavras de dinheiro em português são reconhecidas', () => {
    expect(problems({ ...CONVERTER, sendsOut: ' ' })).toContain('sendsOut');
    for (const name of ['honorarios', 'honorarioMensal', 'mensalidade', 'valorMensalidades', 'anuidade', 'aluguel', 'comissao', 'salario', 'taxas', 'diaria', 'reembolso', 'fretes', 'salario_base']) {
      const card = { ...CADASTRAR, input: { body: z.object({ [name]: z.string() }) }, retry: { kind: 'unica' }, fields: { [name]: { label: 'Campo', as: 'texto' } } } as unknown as FunctionCard;
      expect(problems(card), name).toContain('parece valor');
    }
  });

  it('N4: toda ação diz em quantas etapas a rota grava', () => {
    expect(problems(without(CONVERTER, 'writesOnce'))).toContain('writesOnce');
    expect(problems({ ...CONVERTER, releaseAfterWrite: 'fala com terceiro' })).toContain('writesOnce');
    expect(problems({ ...without(CONVERTER, 'writesOnce'), releaseAfterWrite: ' ' })).toContain('writesOnce');
    expect(problems({ ...without(CONVERTER, 'writesOnce'), releaseAfterWrite: 'fala com terceiro' })).toBe('');
  });

  it('F7-FIX-K4E: a versão é escrita na ficha, e a prova de fora só vale para quem fala com alguém de fora', () => {
    for (const version of [undefined, 0, -1, 1.5, '1']) expect(problems({ ...CONVERTER, version } as unknown as FunctionCard), String(version)).toContain('version');
    const proof = { ...CONVERTER, outcome: { ...CONVERTER.outcome!, outsideProof: 'a consulta lê a resposta do banco' } };
    expect(problems(proof)).toContain('outsideProof');
    expect(problems({ ...proof, sendsOut: 'o banco recebe o pagamento' })).toBe('');
    expect(problems({ ...proof, sendsOut: 'o banco recebe o pagamento', outcome: { ...proof.outcome, outsideProof: ' ' } })).toContain('outsideProof');
  });

  it('N6: a conta em que juros diminuem, desconto aumenta ou só uma parte entra é recusada', () => {
    const input = { params: { id: 'x' }, body: { paidOn: '2026-12-15', interestCents: 500, discountCents: 100 } };
    const { sent } = sentFields(BAIXAR, input);
    const measured = (amount: (body: { interestCents: number; discountCents: number }) => number) => unmeasuredField(BAIXAR, input, sent, (changed) => { const cents = amount(changed.body as never); return cents < 0 ? null : cents; });
    expect(measured(({ interestCents, discountCents }) => 10_000 + interestCents - discountCents)).toBeUndefined();
    expect(measured(({ interestCents, discountCents }) => 10_000 - Math.trunc(interestCents / 100) - discountCents)).toBe('interestCents');
    expect(measured(({ interestCents, discountCents }) => 10_000 + Math.trunc(interestCents / 100) - discountCents)).toBe('interestCents');
    expect(measured(({ interestCents, discountCents }) => 10_000 + interestCents + discountCents)).toBe('discountCents');
    expect(problems({ ...BAIXAR, fields: { ...BAIXAR.fields, interestCents: { label: 'Juros', as: 'centavos', lowers: true } } })).toContain('interestCents');
  });

  it('N6: com dois códigos no endereço, os dois são declarados e aparecem no resumo', () => {
    const two = { ...CONVERTER, route: 'POST /api/sales/documents/:id/convert/:targetId', input: { ...CONVERTER.input, params: z.strictObject({ id: z.uuid(), targetId: z.uuid() }) } } as FunctionCard;
    expect(problems(two)).toContain('params.targetId');
    const declared = { ...two, fields: { 'params.id': { label: 'Orçamento', as: 'registro' }, 'params.targetId': { label: 'Destino', as: 'registro' }, ...two.fields } } as FunctionCard;
    expect(problems(declared)).toBe('');
    expect(describeFields(sentFields(declared, { params: { id: 'um', targetId: 'dois' }, body: { to: 'venda' } }).sent, new Map())).toBe('Orçamento: código "um"; Destino: código "dois"; Transformar em: "venda"');
  });

  it('N6: dinheiro em texto não escapa pelo nome', () => {
    const named = (name: string) => problems({ ...CADASTRAR, input: { body: z.strictObject({ [name]: z.string() }) }, fields: { [name]: { label: 'Campo', as: 'texto' } } });
    for (const name of ['amountPaid', 'valorPago', 'saldo', 'balanceDue', 'totalAPagar', 'unitPrice', 'valor_do_frete', 'jurosMora']) expect(named(name), name).toContain('parece valor');
    for (const name of ['paymentMethod', 'discountType', 'tipoDesconto', 'priceListName', 'paidOn', 'discountReason', 'name', 'notes']) expect(named(name), name).toBe('');
  });
});
