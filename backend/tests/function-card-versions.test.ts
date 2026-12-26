import { readFileSync } from 'node:fs';

import { expect, it } from 'vitest';

import { cardFingerprint } from '../api/src/function-catalog/card-incidents.js';
import { CARD_CONTENT, CARD_VERSIONS, FIELD_CONTENT, OUTCOME_CONTENT, cardContent, cardVersionProblems } from '../api/src/function-catalog/card-versions.js';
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

it('F7-FIX-K4F: mudar o efeito, o valor, a prova ou o que a pessoa confere pede versão nova, campo por campo', () => {
  const emit = { ...EMITIR, outcome: { route: 'GET /api/fiscal/v2/documents/:id', outsideProof: 'a nota só fica rejeitada com a resposta da SEFAZ', answered: () => 'incerto', judge: () => 'incerto' } } as FunctionCard;
  const { outcome } = emit as Json;
  const changes: Record<string, Json> = {
    'outcome some': { outcome: undefined }, 'outcome.route': { outcome: { ...outcome, route: 'GET /api/fiscal/v2/documents' } }, 'outcome.outsideProof': { outcome: { ...outcome, outsideProof: 'outra prova' } },
    'outcome.answered': { outcome: { ...outcome, answered: () => 'aconteceu' } }, 'outcome.judge': { outcome: { ...outcome, judge: () => 'nao_aconteceu' } },
    amountCents: { amountCents: () => 1 }, 'amountCents sem valor': { amountCents: 'sem_valor' }, countItems: { countItems: () => 7 }, resultItems: { resultItems: () => 7 }, maxItems: { maxItems: 77 }, recipients: { recipients: () => [{ name: 'x', channel: 'email' }] },
    fromBefore: { fromBefore: () => ({ x: 1 }) }, describe: { describe: () => ({ summary: 'x', effects: [], reversible: false }) }, preview: { preview: { kind: 'entrada' } }, fields: { fields: { ...emit.fields, extra: { label: 'x', as: 'texto' } } },
    input: { input: {} }, noBody: { noBody: !emit.noBody }, retry: { retry: { kind: 'chave', field: 'outra' } }, risk: { risk: 'leitura' }, exception: { exception: emit.exception === 'dinheiro' ? 'acesso' : 'dinheiro' }, groups: { groups: ['configuracoes'] },
    area: { area: 'atendimento' }, deletes: { deletes: !emit.deletes }, foreignText: { foreignText: !emit.foreignText }, undo: { undo: 'outra.ficha' }, sendsOut: { sendsOut: undefined }, releaseAfterWrite: { releaseAfterWrite: undefined }, createsOnly: { createsOnly: 'só cria' },
  };
  for (const [name, change] of Object.entries(changes)) expect(cardContent({ ...emit, ...change } as FunctionCard), name).not.toBe(cardContent(emit));
  const [path, field] = Object.entries(emit.fields ?? {}).find(([, value]) => value !== 'servidor') as [string, Json];
  for (const change of [{ as: field.as === 'texto' ? 'numero' : 'texto' }, { lowers: true }, { outsideAmount: 'fora' }, { table: 'parties' }, 'servidor']) {
    expect(cardContent({ ...emit, fields: { ...emit.fields, [path]: typeof change === 'string' ? change : { ...field, ...change } } } as FunctionCard), JSON.stringify(change)).not.toBe(cardContent(emit));
  }
  // Trocar a palavra que a pessoa lê não muda a ação.
  expect(cardContent({ ...emit, fields: { ...emit.fields, [path]: { ...field, label: 'Outro nome' } } } as FunctionCard)).toBe(cardContent(emit));
});

it('F7-FIX-K4F: campo novo na ficha, no resultado ou no campo mostrado tem de entrar na lista do vigia', () => {
  const types = readFileSync(new URL('../api/src/function-catalog/types.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const namesIn = (name: string) => { const start = types.indexOf(`export interface ${name} {`); expect(start, name).toBeGreaterThan(-1); return [...types.slice(start, types.indexOf('\n}', start)).matchAll(/^ {2}(\w+)\??[(:]/gmu)].map(([, field]) => field).sort(); };
  expect(namesIn('FunctionCard').length).toBeGreaterThan(30);
  expect(Object.keys(CARD_CONTENT).sort()).toEqual(namesIn('FunctionCard'));
  expect(Object.keys(FIELD_CONTENT).sort()).toEqual(namesIn('ActionField'));
  const outcome = /^ {2}outcome\?: \{ (.+) \};$/mu.exec(types)![1]!.replaceAll(/\([^)]*\)/gu, '()');
  expect([...outcome.matchAll(/(\w+)\??(?:\(\))?: /gu)].map(([, field]) => field).sort()).toEqual(Object.keys(OUTCOME_CONTENT).sort());
  // Quem ficou de fora diz por quê.
  for (const [name, content] of Object.entries(CARD_CONTENT)) if (typeof content === 'string') expect(content.length, name).toBeGreaterThan(10);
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
