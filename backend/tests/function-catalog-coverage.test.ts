/**
 * F7-K1: toda rota do sistema tem ficha, motivo escrito ou fase marcada (REQ-F7-073; adendo da DEC-70, §0 e §4.1).
 *
 * Sem banco e sem servidor: lê o inventário de rotas, o OpenAPI guardado e o catálogo. Rota nova sem decisão derruba com o nome dela.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';
import { fieldProblems } from '../api/src/function-catalog/action-fields.js';
import {
  ACTION_CARDS, CATALOG_LISTS, READ_ROUTES, SCREENS, buildCatalog, buildReadCards, canConfirmOutsideSession, cardJsonSchema, coverageProblems,
} from '../api/src/function-catalog/index.js';

import type { ActionField, CatalogLists, FunctionCard, OpenApiSource } from '../api/src/function-catalog/index.js';

const openapi = JSON.parse(readFileSync(resolve(import.meta.dirname, '../docs/openapi/dz23-api-1.0.openapi.json'), 'utf8')) as OpenApiSource;
const inventory = ROUTE_ACCESS_INVENTORY;
const routes = Object.keys(inventory);
const reads = buildReadCards(openapi);
const realCards = [...reads, ...ACTION_CARDS];
/** Montado dentro de cada teste: rota sem decisão falha com o nome dela, e não como erro de carga do arquivo. */
const realCatalog = () => buildCatalog(inventory, openapi, realCards);

const EMPTY: CatalogLists = { exclusions: [], waiting: [] };

/** Mundo pequeno e SINTETICO: uma consulta, uma ação e o contrato das duas. */
const saleBody = z.object({ total: z.number().int(), note: z.string().optional() });
const miniInventory = { 'GET /api/sintetico': {}, 'POST /api/sintetico': {} };
const miniOpenapi = {
  paths: {
    '/api/sintetico': {
      get: { responses: {} },
      post: { requestBody: { content: { 'application/json': { schema: {
        type: 'object', properties: { note: { type: 'string' }, total: { type: 'integer', minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER } }, required: ['total'],
      } } } } },
    },
  },
};
const readCard: FunctionCard = {
  key: 'sintetico.lista', title: 'Lista SINTETICO', description: 'Lista SINTETICO.', keywords: [], route: 'GET /api/sintetico', groups: ['consultar'],
  area: 'vendas', risk: 'leitura', input: {}, foreignText: false, retry: { kind: 'unica' }, directory: false, since: 1,
};
const actionCard: FunctionCard = {
  key: 'sintetico.criar', title: 'Criar SINTETICO', description: 'Cria um registro SINTETICO.', keywords: [], route: 'POST /api/sintetico',
  groups: ['vender_cobrar'], area: 'vendas', risk: 'alto', input: { body: saleBody }, foreignText: false, preview: { kind: 'entrada' },
  describe: () => ({ summary: 'Criar SINTETICO', effects: [], reversible: false }), amountCents: (input) => (input as { total: number }).total, countItems: 'um',
  // F7-FIX-K4 e K4B: a ficha completa declara os campos, que só cria e que grava de uma vez; sem isso, cada caso abaixo teria um segundo problema.
  // Antes dizia `records: () => []`, a lista vazia que o serviço passou a recusar.
  fields: { note: { label: 'Observação', as: 'texto' }, total: { label: 'Total', as: 'centavos' } }, createsOnly: 'cria um registro SINTETICO', writesOnce: true,
  retry: { kind: 'unica' }, directory: false, since: 1, version: 1,
};
/** A mesma ação com outro corpo, e todos os campos dele declarados como o servidor pede: o caso continua com UM problema só, o que ele prova. */
function withBody(body?: FunctionCard['input']['body']): FunctionCard {
  const fields: Record<string, ActionField> = {};
  const card = { ...actionCard, input: body ? { body } : {}, fields };
  for (const problem of [...fieldProblems(card)]) { const path = /^o campo (\S+) é aceito/u.exec(problem)?.[1]; if (path) fields[path] = { label: path, as: 'texto' }; }
  for (const problem of fieldProblems(card)) { const [, path, as] = /^o campo (\S+) .*declare como (\w+)/u.exec(problem) ?? []; if (path) fields[path] = { label: path, as: as as ActionField['as'] }; }
  return card;
}
const mini = (cards: FunctionCard[], lists: CatalogLists = EMPTY, inv: Record<string, unknown> = miniInventory) => coverageProblems(inv, miniOpenapi, cards, lists);
const without = <K extends keyof FunctionCard>(card: FunctionCard, field: K): FunctionCard => {
  const copy = { ...card };
  delete copy[field];
  return copy;
};

describe('catálogo de funções: cobertura do sistema de verdade', () => {
  it('nenhuma rota do inventário fica sem ficha, motivo ou fase, e nenhuma regra é quebrada', () => {
    expect(coverageProblems(inventory, openapi, realCards)).toEqual([]);
  });

  it('cada rota aparece uma vez só: ficha, motivo, espera da F7 ou fase F8/F9', () => {
    const catalog = realCatalog();
    const all = [...catalog.cards.map((card) => card.route), ...catalog.exclusions.map((item) => item.route), ...catalog.pendingCards, ...catalog.deferredCards.map((item) => item.route)];
    expect(new Set(all).size).toBe(all.length);
    expect(all.length).toBe(routes.length);
  });

  it('FIX-SEG-3 (M2): as conversas do WhatsApp dizem que são conversas, com texto de gente de fora, e pedem a permissão do atendimento', () => {
    for (const route of ['GET /api/whatsapp', 'GET /api/whatsapp/:id'] as const) {
      const card = reads.find((item) => item.route === route)!;
      expect(card.title).toMatch(/convers/iu);
      expect(card.foreignText, route).toBe(true);
      expect(inventory[route]).toMatchObject({ kind: 'profile', checks: [['inbox', 'view']] });
    }
  });

  it('as 394 consultas têm ficha; 33 delas são POST que só calcula prévia ou gera link', () => {
    expect(reads).toHaveLength(394);
    expect(reads.every((card) => card.groups.join() === 'consultar' && (card.risk === 'leitura' || card.risk === 'leitura_sensivel'))).toBe(true);
    expect(READ_ROUTES.filter((route) => route.startsWith('GET '))).toHaveLength(361);
    expect(READ_ROUTES.filter((route) => route.startsWith('POST '))).toHaveLength(33);
  });

  it('SEG-K3-5: pedir arquivo ou análise grava no sistema: é ação à espera de ficha, não consulta', () => {
    for (const route of ['POST /api/reports/exports', 'POST /api/fiscal/v2/exports', 'POST /api/inbox/conversations/:id/intelligence']) {
      expect(READ_ROUTES, route).not.toContain(route);
      expect(CATALOG_LISTS.waiting.find((item) => item.route === route)?.risk, route).toBe('medio');
    }
  });

  it('consulta sensível vem marcada: chaves, conexões, pessoas, trilha, dados bancários, comissão e dados pessoais', () => {
    for (const route of ['GET /api/developer/api-keys', 'GET /api/users', 'GET /api/audit', 'GET /api/finance/bank-accounts', 'GET /api/commissions', 'GET /api/parties/:id/personal-data']) {
      expect(reads.find((card) => card.route === route)?.risk, route).toBe('leitura_sensivel');
    }
  });

  it('consulta que devolve texto de gente de fora vem marcada', () => {
    for (const route of ['GET /api/inbox/conversations', 'GET /api/inbox/v2/conversations/:id/panel', 'GET /api/fiscal/v2/received/:id', 'GET /api/finance/bank-transactions', 'GET /api/marketplaces/orders', 'GET /api/search']) {
      expect(reads.find((card) => card.route === route)?.foreignText, route).toBe(true);
    }
    expect(reads.find((card) => card.route === 'GET /api/finance/balances')?.foreignText).toBe(false);
  });

  it('o que o contrato não descreve vira pendência, não ficha muda', () => {
    const catalog = realCatalog();
    const gapsOf = (route: string) => catalog.fieldGaps.find((item) => item.route === route)?.gaps.map((gap) => gap.kind) ?? [];
    expect(gapsOf('GET /api/search')).toContain('filtros_so_em_texto');
    expect(gapsOf('GET /api/developer/api-keys')).toContain('filtros_nao_declarados');
    // F7-K7: estas duas passaram a publicar os filtros.
    for (const route of ['GET /api/finance/titles', 'GET /api/calendar']) expect(gapsOf(route), route).toEqual(['resposta']);
    expect(gapsOf('POST /api/fiscal/preview')).toContain('corpo');
    expect(gapsOf('GET /api/finance/charges')).not.toContain('filtros_nao_declarados');
    expect(reads.every((card) => card.description.length > 20 && card.description.length <= 300)).toBe(true);
  });

  it('os campos declarados no contrato chegam à ficha, com tipo e limite', () => {
    const charges = reads.find((card) => card.route === 'GET /api/finance/charges');
    if (!charges) throw new Error('sem ficha de cobranças');
    const schema = cardJsonSchema(charges);
    expect(Object.keys(schema.query?.properties ?? {}).length).toBe(8);
    expect(charges.input.query?.safeParse({ limit: 'muitos' }).success).toBe(false);
    const one = reads.find((card) => card.route === 'GET /api/parties/:id');
    expect(one?.input.params?.safeParse({}).success).toBe(false);
  });

  it('o esquema dos campos sai igual em qualquer ordem de chamada', () => {
    expect(JSON.stringify(buildReadCards(openapi).map(cardJsonSchema))).toBe(JSON.stringify(reads.map(cardJsonSchema)));
  });

  it('R-F7-76: nenhuma função da F8 ou da F9 cai no mesmo grupo e área de uma ação da F7', () => {
    const f7 = new Set([
      ...ACTION_CARDS.flatMap((card) => card.groups.map((group) => `${group}/${card.area}`)),
      ...CATALOG_LISTS.waiting.filter((item) => item.phase === 'F7').map((item) => `${item.group}/${item.area}`),
    ]);
    const later = CATALOG_LISTS.waiting.filter((item) => item.phase !== 'F7' && f7.has(`${item.group}/${item.area}`));
    expect(later.map((item) => item.route)).toEqual([]);
  });

  it('caminho antigo aponta para um caminho novo que existe e não é outro antigo', () => {
    const replaced = CATALOG_LISTS.exclusions.filter((item) => item.replacedBy !== undefined);
    expect(replaced).toHaveLength(19);
    for (const item of replaced) {
      expect(routes, item.route).toContain(item.replacedBy);
      expect(CATALOG_LISTS.exclusions.some((other) => other.route === item.replacedBy), item.route).toBe(false);
    }
  });

  it('cada link de tela existe nas telas do aplicativo', () => {
    const app = resolve(import.meta.dirname, '../../src/app');
    expect(existsSync(app)).toBe(true);
    const source = `${readFileSync(resolve(app, 'router.tsx'), 'utf8')}${readFileSync(resolve(app, 'modules/registry.ts'), 'utf8')}`;
    for (const screen of SCREENS) expect(source.includes(`"${screen}"`) || source.includes(`"${screen.slice(1)}"`), screen).toBe(true);
  });
});

describe('catálogo de funções: o que derruba', () => {
  it('o mundo pequeno de exemplo está certo', () => {
    expect(mini([readCard, actionCard])).toEqual([]);
  });

  it('rota nova sem ficha, motivo ou fase derruba com o nome dela', () => {
    expect(coverageProblems({ ...inventory, 'POST /api/rota-inventada': {} }, openapi, realCards)).toEqual([expect.stringContaining('POST /api/rota-inventada')]);
    expect(coverageProblems({ ...inventory, 'GET /api/consulta-inventada': {} }, openapi, realCards)).toEqual([expect.stringContaining('GET /api/consulta-inventada')]);
  });

  it('ficha, motivo ou espera de rota que não existe', () => {
    const ghost = { ...readCard, key: 'sintetico.fantasma', route: 'GET /api/fantasma' as const };
    expect(mini([readCard, actionCard, ghost]).join()).toContain('GET /api/fantasma');
    expect(mini([readCard, actionCard], { exclusions: [{ route: 'GET /api/fantasma', reason: 'SINTETICO' }], waiting: [] }).join()).toContain('GET /api/fantasma');
  });

  it('motivo vazio', () => {
    expect(mini([actionCard], { exclusions: [{ route: 'GET /api/sintetico', reason: '  ' }], waiting: [] })).toEqual([expect.stringMatching(/GET \/api\/sintetico.*motivo/u)]);
  });

  it('rota na lista de espera que já tem ficha', () => {
    const waiting = [{ route: 'POST /api/sintetico', phase: 'F7' as const, title: 'Criar', keywords: [], group: 'vender_cobrar' as const, area: 'vendas' as const, risk: 'alto' as const }];
    expect(mini([readCard, actionCard], { exclusions: [], waiting })).toEqual([expect.stringMatching(/POST \/api\/sintetico.*mais de um lugar/u)]);
  });

  it.each([
    ['ação sem prévia', without(actionCard, 'preview'), 'prévia'],
    ['ação sem resumo', without(actionCard, 'describe'), 'resumo'],
    ['risco alto sem valor', without(actionCard, 'amountCents'), 'valor'],
    ['risco médio sem valor', { ...without(actionCard, 'amountCents'), risk: 'medio' as const }, 'valor'],
    ['ação que não diz como conta os itens', without(actionCard, 'countItems'), 'itens'],
    ['ação que conta os itens sem dizer o máximo', { ...actionCard, countItems: () => 2, resultItems: () => 2 }, 'maxItems'],
    ['ação que conta os itens sem conferir na resposta (SEG2-5)', { ...actionCard, countItems: () => 2, maxItems: 20 }, 'resultItems'],
    ['ação com máximo quebrado', { ...actionCard, countItems: () => 2, resultItems: () => 2, maxItems: 1.5 }, 'maxItems'],
    ['ação com máximo zero', { ...actionCard, countItems: () => 2, resultItems: () => 2, maxItems: 0 }, 'maxItems'],
    ['chave de repetição que não é campo do corpo', { ...actionCard, retry: { kind: 'chave' as const, field: 'chave' } }, 'chave'],
    ['risco tela sem exceção', { ...actionCard, risk: 'tela' as const }, 'exceção'],
    ['exceção fora do risco tela', { ...actionCard, exception: 'dinheiro' as const }, 'exceção'],
    ['exceção na vitrine publicada', { ...actionCard, risk: 'tela' as const, exception: 'dinheiro' as const, directory: true }, 'vitrine'],
    ['prévia em rota que não existe', { ...without(actionCard, 'createsOnly'), records: () => [{ table: 'parties' as const, id: '00000000-0000-4000-8000-000000000001' }], preview: { kind: 'rota' as const, route: 'POST /api/fantasma' } }, 'POST /api/fantasma'],
    ['resultado em rota que não existe', { ...actionCard, outcome: { route: 'GET /api/fantasma' } }, 'GET /api/fantasma'],
    ['desfazer por ficha que não existe', { ...actionCard, undo: 'sintetico.nada' }, 'sintetico.nada'],
    ['ação disfarçada de consulta', { ...actionCard, groups: ['consultar' as const] }, 'grupo'],
    ['ação sem grupo', { ...actionCard, groups: [] }, 'grupo'],
    ['descrição longa', { ...actionCard, description: 'x'.repeat(301) }, 'descrição'],
    ['corpo diferente do da rota', withBody(z.object({ total: z.string() })), 'corpo'],
    ['corpo da rota esquecido na ficha', withBody(), 'corpo'],
    ['F7-FIX-K4: campo do corpo que a pessoa não veria', { ...actionCard, fields: { total: actionCard.fields!.total! } }, 'o campo note é aceito pela rota'],
    ['F7-FIX-K4: prévia de registro sem dizer qual', { ...without(actionCard, 'createsOnly'), preview: { kind: 'registro' as const, route: 'GET /api/sintetico' } }, 'records'],
    ['F7-FIX-K4B: ação que não diz o que muda nem que só cria', without(actionCard, 'createsOnly'), 'createsOnly'],
    ['F7-FIX-K4B: ação que não diz se grava de uma vez', without(actionCard, 'writesOnce'), 'writesOnce'],
    ['F7-FIX-K4E: ação que não diz a versão', without(actionCard, 'version'), 'version'],
  ])('%s', (_name, card, text) => {
    const problems = mini([readCard, card]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('sintetico.criar');
    expect(problems[0]).toContain(text);
  });

  it.each([
    ['lista no corpo', z.object({ ids: z.array(z.string()) })],
    ['lista dentro de um campo', z.object({ venda: z.object({ itens: z.array(z.string()).optional() }) })],
    ['lista em uma das alternativas', z.object({ alvo: z.union([z.string(), z.array(z.string())]) })],
    ['lista que pode ser nula', z.object({ ids: z.array(z.string()).nullable() })],
    ['mapa de campos livres', z.object({ quantidades: z.record(z.string(), z.number()) })],
    ['campo aberto', z.object({ qualquer: z.unknown() })],
    ['corpo com campos a mais', z.looseObject({ id: z.string() })],
    ['par de valores', z.object({ par: z.tuple([z.string(), z.string()]) })],
    ['campo aberto ao lado de alternativas (SEG2-5)', z.looseObject({ alvo: z.union([z.object({ a: z.string() }), z.object({ b: z.string() })]) })],
  ])('SEG-K3-2: %s não pode dizer que é um item só', (_name, body) => {
    const contract = { paths: { '/api/sintetico': { get: {}, post: { requestBody: { content: { 'application/json': { schema: cardJsonSchema({ input: { body } }).body } } } } } } } as OpenApiSource;
    const problems = (over: Partial<FunctionCard>) => coverageProblems(miniInventory, contract, [readCard, { ...withBody(body), ...over }], EMPTY);
    expect(problems({})).toEqual([expect.stringMatching(/sintetico\.criar.*aceita lista/u)]);
    expect(problems({ countItems: () => 2, resultItems: () => 2, maxItems: 20 })).toEqual([]);
  });

  it('SEG-K3-2: campos simples, opcionais, nulos ou de escolha são um item só', () => {
    const body = z.object({ a: z.string().nullable(), b: z.enum(['x', 'y']).optional(), c: z.literal(1), d: z.object({ e: z.boolean() }), f: z.union([z.string(), z.number()]) });
    const contract = { paths: { '/api/sintetico': { get: {}, post: { requestBody: { content: { 'application/json': { schema: cardJsonSchema({ input: { body } }).body } } } } } } } as OpenApiSource;
    expect(coverageProblems(miniInventory, contract, [readCard, withBody(body)], EMPTY)).toEqual([]);
  });

  it('SEG-K3-10: corpo sem nenhum campo descrito não vira ação', () => {
    const body = z.record(z.string(), z.unknown());
    const contract = { paths: { '/api/sintetico': { get: {}, post: { requestBody: { content: { 'application/json': { schema: cardJsonSchema({ input: { body } }).body } } } } } } } as OpenApiSource;
    expect(coverageProblems(miniInventory, contract, [readCard, { ...withBody(body), countItems: () => 1, resultItems: () => 1, maxItems: 1 }], EMPTY)).toEqual([expect.stringMatching(/não descreve os campos/u)]);
  });

  it('corpo que a rota não descreve no contrato', () => {
    const undocumented = { paths: { '/api/sintetico': { get: {}, post: {} } } };
    expect(coverageProblems(miniInventory, undocumented, [readCard, actionCard], EMPTY)).toEqual([expect.stringMatching(/sintetico\.criar.*documentBody/u)]);
  });

  it('ficha e contrato calados sobre o corpo: derruba, até alguém conferir a rota e afirmar que ela não recebe corpo', () => {
    const undocumented = { paths: { '/api/sintetico': { get: {}, post: {} } } };
    const silent = withBody();
    expect(coverageProblems(miniInventory, undocumented, [readCard, silent], EMPTY)).toEqual([expect.stringMatching(/sintetico\.criar.*noBody/u)]);
    expect(coverageProblems(miniInventory, undocumented, [readCard, { ...silent, noBody: true }], EMPTY)).toEqual([]);
    expect(mini([readCard, { ...actionCard, noBody: true }])).toEqual([expect.stringMatching(/sintetico\.criar.*noBody/u)]);
  });

  it('chave repetida não sobe', () => {
    const twin = { ...actionCard, key: readCard.key };
    expect(() => buildCatalog(miniInventory, miniOpenapi, [readCard, twin], EMPTY)).toThrow(/sintetico\.lista.*repetida/u);
  });

  it('catálogo com qualquer problema não sobe', () => {
    expect(() => buildCatalog(miniInventory, miniOpenapi, [readCard], EMPTY)).toThrow(/POST \/api\/sintetico/u);
  });

  it('função de risco tela nunca é confirmada fora da sessão', () => {
    expect(canConfirmOutsideSession({ risk: 'tela' })).toBe(false);
    expect(canConfirmOutsideSession(actionCard)).toBe(true);
  });
});
