import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { likenessTo } from '../api/src/function-catalog/same-request.js';
import { cancelInstallmentsBody } from '../api/src/routes/finance/titles.schemas.js';
import { BAIXAR, CADASTRAR } from './helpers/f7-fichas-acao.js';

import type { FunctionCard } from '../api/src/function-catalog/types.js';

/* F7-FIX-K4C (A5): o mesmo pedido escrito de outro jeito é reconhecido; dado de verdade diferente continua diferente. Dados SINTETICOS. */
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste
const ONE = '0a91568c-cc26-4892-8bb2-ecee83fa92dc';
const TWO = '20dfec54-8482-443b-b4f2-e1ba4ff4fd45';
const ACCOUNT = '8b33d4b9-8482-443b-b4f2-e1ba4ff4fd45';
const compare = (card: object, a: object, b: object, open = true) => likenessTo(card as FunctionCard, a as never)(b, open) ?? 'diferente';
const person = (more: object = {}) => ({ body: { kind: 'pf', roles: ['customer'], name: 'Maria SINTETICO', ...more } });

describe('F7-FIX-K4C (A5): quando dois pedidos são o mesmo', () => {
  it.each([
    ['telefone com máscara', { phone: '11988887777' }, { phone: '(11) 98888-7777' }],
    ['telefone com o código do país', { phone: '11988887777' }, { phone: '+55 11 98888-7777' }],
    ['ponto final e pontuação no nome', { name: 'Padaria Central Ltda.' }, { name: 'PADARIA CENTRAL LTDA' }],
    ['papel a mais', { roles: ['customer'] }, { roles: ['supplier', 'customer'] }],
    ['CEP com traço', { addresses: [{ kind: 'main', postalCode: '01310100', street: 'Avenida Paulista' }] }, { addresses: [{ kind: 'main', postalCode: '01310-100', street: 'Avenida Paulista', number: '1' }] }],
    ['observação a mais', {}, { notes: 'SINTETICO' }],
  ])('%s: parecido', (_name, a, b) => { expect(compare(CADASTRAR, person(a), person(b))).toBe('parecido'); expect(compare(CADASTRAR, person(b), person(a))).toBe('parecido'); });

  it('CPF com máscara e número escrito de outro jeito', () => {
    const card = { ...CADASTRAR, retry: { kind: 'unica' }, input: { body: z.object({ document: z.string(), quantity: z.string() }) }, fields: { document: { label: 'CPF', as: 'texto' }, quantity: { label: 'Quantidade', as: 'quantidade' } } };
    const of = (document: string, quantity: string) => ({ body: { document, quantity } });
    for (const [document, quantity] of [['529.982.247-25', '1'], ['52998224725', '1.0'], ['52998224725', '1,000'], ['52998224725', '01']] as const) expect(compare(card, of('52998224725', '1'), of(document, quantity)), `${document} ${quantity}`).toMatch(/igual|parecido/u);
    for (const [document, quantity] of [['52998224725', '10'], ['52998224725', '1.5'], ['11144477735', '1']] as const) expect(compare(card, of('52998224725', '1'), of(document, quantity)), `${document} ${quantity}`).toBe('diferente');
  });

  it('dado de verdade diferente continua diferente', () => {
    expect(compare(CADASTRAR, person({ document: '52998224725' }), person({ document: '11144477735' }))).toBe('diferente');
    expect(compare(CADASTRAR, person(), person({ name: 'João SINTETICO' }))).toBe('diferente');
    expect(compare(CADASTRAR, person({ phone: '11988887777' }), person({ phone: '11988887778' }))).toBe('diferente');
    expect(compare(CADASTRAR, person({ birthDate: '1990-01-02' }), person({ birthDate: '1990-02-01' }))).toBe('diferente');
  });

  it('sem resultado certo, o mesmo registro basta, venha no endereço ou no corpo; a conta do banco igual não', () => {
    const settle = (id: string, more: object = {}) => ({ params: { id }, body: { paidOn: '2026-12-15', bankAccountId: ACCOUNT, method: 'pix', ...more } });
    expect(compare(BAIXAR, settle(ONE), settle(ONE, { paidOn: '2026-12-16' }))).toBe('parecido');
    expect(compare(BAIXAR, settle(ONE), settle(ONE, { paidOn: '2026-12-16' }), false)).toBe('diferente');
    expect(compare(BAIXAR, settle(ONE), settle(TWO))).toBe('diferente');
    const cancel = { ...BAIXAR, route: 'POST /api/finance/installments/cancel', retry: { kind: 'unica' }, input: { body: cancelInstallmentsBody }, fields: {}, records: (input: Json) => input.body.installmentIds.map((id: string) => ({ table: 'fin_installments', id })) };
    const of = (ids: string[], reason: string) => ({ body: { installmentIds: ids, reason } });
    expect(compare(cancel, of([ONE], 'erro de digitação'), of([ONE, TWO], 'cliente desistiu'))).toBe('parecido');
    expect(compare(cancel, of([ONE], 'erro de digitação'), of([TWO], 'cliente desistiu'))).toBe('diferente');
  });

  it('pedido guardado de antes, que a ficha de hoje não entende, não derruba a conferência', () => {
    const card = { ...BAIXAR, records: () => { throw new TypeError('SINTETICO'); } };
    expect(compare(card, { params: { id: ONE }, body: {} }, { params: { id: ONE }, body: { method: 'pix' } })).toBe('parecido');
    expect(compare(BAIXAR, { params: { id: ONE } }, null as never)).toBe('diferente');
  });
});
