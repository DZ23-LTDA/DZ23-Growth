import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F2-FIX17 (item 6, nota do parecer J3): a limpeza (afterAll) das integrações da FIX13 e da FIX14 engolia
 * erro com `.catch(() => undefined)` — sobra de dado entre suítes passava calada. Agora a falha da limpeza
 * aparece (a suíte falha) e a conexão do admin fecha mesmo assim (finally).
 */
const FILES = ['f2-fix13.integration.test.ts', 'f2-fix14-catalogo-codigo.integration.test.ts'];

function afterAllBlock(source: string): string {
  const start = source.indexOf('afterAll(');
  expect(start).toBeGreaterThan(-1);
  return source.slice(start, source.indexOf('\n  });', start));
}

describe('F2-FIX17: limpeza das integrações não engole erro', () => {
  for (const file of FILES) {
    it(`${file}: afterAll sem catch vazio, com finally fechando a conexão`, () => {
      const block = afterAllBlock(readFileSync(new URL(`./${file}`, import.meta.url), 'utf8'));
      expect(block).toContain('await cleanup()');
      expect(block).not.toMatch(/\.catch\(\s*\(\)\s*=>\s*undefined\s*\)/u);
      expect(block).toMatch(/finally\s*\{[\s\S]*admin\.end\(\)/u);
    });
  }
});
