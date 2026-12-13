import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { AccessContextError } from '../api/src/access-control/access.service.js';
import { fiscalCreateOwnOnly } from '../api/src/plugins/fiscal-telecom.js';

import type { FastifyRequest } from 'fastify';

/*
 * FIX-O9 (item 20): a decisão "só os seus" falha FECHADA só no erro esperado — sessão sem empresa (`AccessContextError`). Qualquer
 * outro erro (banco fora, defeito) PROPAGA (500 com log), em vez de virar "só os seus" calado e esconder a falha.
 */
const pluginsDir = fileURLToPath(new URL('../api/src/plugins/', import.meta.url));
const fiscalPlugins = readdirSync(pluginsDir).filter((name) => /^(public-)?fiscal.*\.ts$/u.test(name)).sort();

const requestWith = (forRequest: () => Promise<unknown>) => ({ actor: { id: 'pessoa-SINTETICA' }, server: { access: { forRequest } } }) as unknown as FastifyRequest;

describe('FIX-O9 (20): "só os seus" não engole erro', () => {
  it('nenhum plugin fiscal tem `catch {` que devolve "só os seus" (true) sem olhar o erro', () => {
    const offenders: string[] = [];
    for (const name of fiscalPlugins) {
      const source = readFileSync(`${pluginsDir}${name}`, 'utf8').replace(/\r\n/gu, '\n');
      const pattern = /catch\s*\{\s*(?:return\s+true|ownOnly\s*=\s*true)\s*;?\s*\}/gu;
      for (const match of source.matchAll(pattern)) offenders.push(`${name}:${source.slice(0, match.index).split('\n').length}`);
    }
    expect(fiscalPlugins.length).toBeGreaterThan(10);
    expect(offenders).toEqual([]);
  });

  it('fiscalCreateOwnOnly: sessão sem empresa → só os seus; outro erro → propaga', async () => {
    await expect(fiscalCreateOwnOnly(requestWith(async () => { throw new AccessContextError(); }))).resolves.toBe(true);
    await expect(fiscalCreateOwnOnly(requestWith(async () => { throw new Error('banco fora do ar SINTETICO'); }))).rejects.toThrow(/banco fora do ar/u);
  });
});
