import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, expect } from 'vitest';

// @ts-expect-error -- JavaScript puro, sem tipos: também é carregado por `node --import` nos processos filhos.
import barreira from './barreira-rede.mjs';

/** Antes de cada arquivo de teste: liga a barreira, leva-a aos filhos e reprova quem tentar sair. */
const opcao = `--import=${new URL('./barreira-rede.mjs', import.meta.url).href}`;
process.env.DZ23_BARREIRA_LOG = join(tmpdir(), `dz23-barreira-rede-${process.pid}.log`);
Object.assign(process.env, barreira.ambiente({ NODE_OPTIONS: process.env.NODE_OPTIONS ?? opcao }));
delete process.env.DZ23_BARREIRA_CONTEXTO;

barreira.filho = false;
barreira.contexto = () => {
  const { currentTestName, testPath } = expect.getState();
  const arquivo = testPath?.replaceAll('\\', '/').replace(/^.*\/tests\//u, 'tests/') ?? 'arquivo desconhecido';
  return currentTestName ? `${arquivo} > ${currentTestName}` : arquivo;
};
afterEach(() => barreira.cobrar());
afterAll(() => barreira.cobrar());
