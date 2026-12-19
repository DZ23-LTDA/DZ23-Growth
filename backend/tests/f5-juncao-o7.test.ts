import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { MENU_MODULE_IDS, isMenuModuleId } from '../shared/src/menu-modules.js';

/*
 * Junção da onda 7 da F5 (F1 telas de compras, F2 telas de estoque, E5 telas da OS, H2 matriz de acesso), lado do servidor:
 *   - H2: a integração nova `f5-acesso-cruzado` roda no job postgres-integration do ci.yml, logo depois da junção da onda 6;
 *   - E5: a empresa pode fixar "Ordens de serviço" no menu (o servidor valida o id pela lista MENU_MODULE_IDS).
 * O lado do navegador (registro, rotas, Configurações › Estoque, links do estoque) está em src/app/f5-juncao-o7.test.tsx.
 */
const read = (url: URL) => readFileSync(url, 'utf8').replace(/\r\n/gu, '\n');

describe('junção F5 onda 7: CI e menu fixado', () => {
  it('a integração da matriz de acesso (H2) roda no postgres-integration, uma vez, logo depois de f5-juncao-o6', () => {
    const ci = read(new URL('../../.github/workflows/ci.yml', import.meta.url));
    const job = ci.slice(ci.indexOf('  postgres-integration:'));
    const run = job.split('\n').find((line) => line.includes('run: npm test -- --run'))!;
    const words = run.trim().split(/\s+/u);
    expect(words.filter((word) => word === 'tests/f5-acesso-cruzado.integration.test.ts')).toHaveLength(1);
    expect(words[words.indexOf('tests/f5-juncao-o6.integration.test.ts') + 1]).toBe('tests/f5-acesso-cruzado.integration.test.ts');
  });

  it("'ordens-servico' é um id de menu que a empresa pode fixar", () => {
    expect(MENU_MODULE_IDS).toContain('ordens-servico');
    expect(isMenuModuleId('ordens-servico')).toBe(true);
  });
});
