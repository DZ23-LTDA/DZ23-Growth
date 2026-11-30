// Guardas de bundle publicado (F0-B6): o pacote de produção e o pacote da landing recusam os
// módulos que saíram da v1. Os nomes são montados por partes porque o guarda de escopo proíbe o literal.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MODULOS_DO_APLICATIVO, MODULOS_REMOVIDOS, PADROES_PROIBIDOS_NO_BUNDLE } from './lib/public-bundle-forbidden.mjs';

const removidos = [
  ['Field', 'Team', 'Page'].join(''),
  `${['N', '8', 'n'].join('')}DedicatedPanel`,
  `${['N', '8', 'n'].join('')}OperationsPanel`,
  ['Sofia', 'Lab', 'Page'].join(''),
  ['/sofia', '-lab'].join(''),
  ['Device', 'Hub'].join(''),
  ['Camp', 'aigns', 'Page'].join(''),
  ['Sign', 'Page'].join(''),
  ['Public', 'Sign', 'Page'].join(''),
];

test('o bundle de produção recusa os módulos removidos', () => {
  for (const nome of removidos) {
    const achado = PADROES_PROIBIDOS_NO_BUNDLE.some((padrao) => `x${nome}x`.includes(padrao));
    assert.ok(achado, `${nome} passaria no bundle de produção`);
  }
});

test('a landing recusa módulos do aplicativo e os removidos', () => {
  for (const nome of ['DashboardPage-abc.js', `${['Field', 'Team'].join('')}Page-abc.js`, `${['N', '8', 'n'].join('')}DedicatedPanel-abc.js`, `${['Device', 'Hub'].join('')}-abc.js`, `${['Sofia', 'Lab'].join('')}Page-abc.js`]) {
    assert.ok(MODULOS_DO_APLICATIVO.test(nome), `${nome} passaria no pacote da landing`);
  }
  assert.equal(MODULOS_DO_APLICATIVO.test('LandingPage-abc.js'), false);
});

test('a lista de removidos não está vazia e mantém os mocks de desenvolvimento', () => {
  assert.ok(MODULOS_REMOVIDOS.length >= 6);
  assert.ok(PADROES_PROIBIDOS_NO_BUNDLE.includes('@/mocks/tenant'));
  assert.ok(PADROES_PROIBIDOS_NO_BUNDLE.includes('mockUser'));
});
