import { expect, it } from 'vitest';

import { cardFingerprint } from '../api/src/function-catalog/card-incidents.js';
import { CARD_VERSIONS, cardContent, cardVersionProblems } from '../api/src/function-catalog/card-versions.js';
import { ACTION_CARDS } from '../api/src/function-catalog/index.js';
import { CADASTRAR, CONVERTER, EMITIR } from './helpers/f7-fichas-acao.js';

import type { FunctionCard } from '../api/src/function-catalog/types.js';

/* F7-FIX-K4E (B6): a ficha desligada volta pela versão, e a versão só muda por decisão de alguém. */
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any -- a entrada já passou pelo esquema da rota
const links = [{ table: 'fin_documents', of: 'sales_documents', column: 'origin_ref', why: 'o título da venda' }];
const card: FunctionCard = { ...CONVERTER, version: 1, alsoUpdates: links };
const known = { [card.key]: { 1: cardContent(card) } };

it('vigia: o que cada ficha publicada diz da rota é o que está registrado para a versão dela', () => {
  expect(cardVersionProblems(ACTION_CARDS)).toEqual([]);
  for (const [key, versions] of Object.entries(CARD_VERSIONS)) for (const [version, content] of Object.entries(versions)) { expect(Number(version), key).toBeGreaterThan(0); expect(content, key).toMatch(/^[0-9a-f]{64}$/u); }
});

it('mudou o que a ficha diz e a versão é a mesma: reprova; com a versão nova, pede o registro dela', () => {
  const changes: Partial<FunctionCard>[] = [
    { route: 'POST /api/sales/documents/:id/cancel' }, { records: (input: Json) => [{ table: 'sales_documents', id: input.params.outro }] }, { sendsOut: 'um e-mail' }, { alsoUpdates: [] },
    { alsoUpdates: [{ ...links[0]!, column: 'party_id' }] }, { alsoUpdates: [...links, { table: 'fin_installments', of: 'fin_documents', column: 'document_id', why: 'as parcelas' }] },
  ];
  for (const change of changes) {
    const changed = { ...card, ...change };
    expect(cardVersionProblems([changed], known).join(), JSON.stringify(change)).toContain('a versão continua 1');
    const next = { ...changed, version: 2 };
    expect(cardVersionProblems([next], known).join()).toContain(cardContent(next));
    expect(cardVersionProblems([next], { [card.key]: { ...known[card.key], 2: cardContent(next) } })).toEqual([]);
  }
  const { writesOnce: _once, ...twice } = card;
  expect(cardVersionProblems([{ ...twice, releaseAfterWrite: 'grava antes de enviar' }], known)).toHaveLength(1);
  // Voltar para um número antigo não vale: ele pode estar desligado.
  expect(cardVersionProblems([card], { [card.key]: { ...known[card.key], 2: 'f'.repeat(64) } }).join()).toContain('ficou para trás');
});

it('reescrever um motivo, um título ou a descrição não pede versão nova', () => {
  expect(cardVersionProblems([{ ...card, title: 'Outro título', description: 'Outra.', alsoUpdates: [{ ...links[0]!, why: 'o título a receber da venda' }] }], known)).toEqual([]);
  for (const [one, two] of [[CADASTRAR, { ...CADASTRAR, createsOnly: 'outro motivo' }], [EMITIR, { ...EMITIR, sendsOut: 'outra frase', releaseAfterWrite: 'outra frase' }]] as const) expect(cardContent(two)).toBe(cardContent(one));
});

it('a marca do servidor é a chave, a rota e a versão: compilar de outro jeito não religa nada', () => {
  const same = { ...card, records: Object.assign(() => [], { toString: () => 'function(e){return[]}' }) };
  expect(cardFingerprint(same)).toBe(cardFingerprint(card));
  expect(new Set([card, { ...card, version: 2 }, { ...card, key: 'vendas.outra' }, { ...card, route: 'POST /api/sales/documents/:id/cancel' as const }].map(cardFingerprint)).size).toBe(4);
});
