import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/** A barreira de rede vale para toda a bateria: está na configuração, nos dois projetos, e instalada em quem roda este arquivo. */
describe('barreira de rede dos testes na configuração do vitest', () => {
  const config = readFileSync(new URL('../vitest.config.cts', import.meta.url), 'utf8');

  it('a configuração carrega a barreira antes de cada arquivo, nos dois projetos', () => {
    expect(config).toMatch(/\n {4}setupFiles: \['\.\/tests\/helpers\/barreira-rede\.setup\.ts'\],/u);
    expect(config.match(/setupFiles/gu)).toHaveLength(1);
    expect(config.match(/extends: true,/gu)).toHaveLength(2);
  });

  it('está instalada neste processo, que não a importa', () => {
    expect((globalThis as Record<symbol, unknown>)[Symbol.for('dz23.barreira-rede')]).toBeDefined();
  });
});
