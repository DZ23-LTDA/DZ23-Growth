/*
 * F7-FILA-EXTERNA (b): as fichas das nove rotas que emitem nota. Estão prontas e DESLIGADAS (R-F7-84): o catálogo as aceitaria, e não as tem. A prova de que
 * cada ligação de `alsoUpdates` existe no banco está em `f7-fila-eventos-nota.integration.test.ts`.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';
import { ACTION_CARDS, CATALOG_LISTS, buildReadCards, coverageProblems } from '../api/src/function-catalog/index.js';
import { FISCAL_ISSUE_CARDS } from '../api/src/function-catalog/entries/fiscal-issue.js';
import { EXTERNAL_EFFECTS } from '../api/src/function-catalog/external-effects.js';

import type { OpenApiSource } from '../api/src/function-catalog/index.js';

const openapi = JSON.parse(readFileSync(resolve(import.meta.dirname, '../docs/openapi/dz23-api-1.0.openapi.json'), 'utf8')) as OpenApiSource;
const routes = FISCAL_ISSUE_CARDS.map(({ route }) => route as string).sort();
const id = '11111111-1111-4111-8111-111111111111';

describe('F7-FILA-EXTERNA: fichas de emitir nota', () => {
  it('são as nove rotas de emissão, e nenhuma está ligada', () => {
    const issuing = Object.entries(EXTERNAL_EFFECTS).filter(([, { to, guarantee }]) => to.endsWith('a emissão') && guarantee === 'chave').map(([route]) => route).sort();
    expect(routes).toEqual(issuing);
    expect(routes).toHaveLength(9);
    expect(ACTION_CARDS.filter(({ route }) => routes.includes(route))).toEqual([]);
    expect(CATALOG_LISTS.waiting.filter(({ route }) => routes.includes(route))).toHaveLength(9);
  });

  it('no dia de ligar, o catálogo as aceita: basta sair da lista de espera', () => {
    const lists = { ...CATALOG_LISTS, waiting: CATALOG_LISTS.waiting.filter(({ route }) => !routes.includes(route)) };
    expect(coverageProblems(ROUTE_ACCESS_INVENTORY, openapi, [...buildReadCards(openapi), ...ACTION_CARDS, ...FISCAL_ISSUE_CARDS], lists)).toEqual([]);
  });

  it('a nota que não saiu volta na mesma linha: a ficha da operação diz isso à pessoa', () => {
    const again = (card: (typeof FISCAL_ISSUE_CARDS)[number]) => card.alsoUpdates?.some(({ table }) => table === 'fiscal_documents') === true
      || card.records?.({ params: { id }, body: { establishmentId: id } }).some(({ table }) => table === 'fiscal_documents') === true;
    expect(FISCAL_ISSUE_CARDS.filter((card) => !again(card)).map(({ key }) => key)).toEqual(['notas.emitir_avulsa', 'notas.emitir_devolucao_compra']);
  });
});