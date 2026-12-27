import { describe, expect, it } from 'vitest';

import { QdrantHttpClientAdapter, createQdrantMemoryConfig, memoryOwner } from '../api/src/ai/memory/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { validEnv } from './helpers/env.js';

/* SEG-13: o que vai ao índice por HTTP: filtro de dono na busca e limpeza dos itens sem etiqueta de empresa. */
function adapterWith(answers: Record<string, unknown>) {
  const calls: Array<{ path: string; body: unknown }> = [];
  const adapter = new QdrantHttpClientAdapter(createQdrantMemoryConfig(ConfigService.fromEnv(validEnv()).env), async (url, init) => {
    const { pathname } = new URL(String(url));
    calls.push({ path: pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify({ result: answers[pathname] ?? {} }), { status: 200 });
  });
  return { adapter, calls };
}
const unowned = { must: [{ is_empty: { key: 'metadata.companyId' } }] };

describe('SEG-13: índice da memória', () => {
  it('a busca leva o inquilino e a empresa no filtro da consulta', async () => {
    const { adapter, calls } = adapterWith({ '/collections/dz23_t_support/points/search': [] });
    await adapter.search({ collectionName: 'dz23_t_support', vector: [1], topK: 5, owner: memoryOwner('t', 'empresa-a') });
    expect(calls[0]?.body).toMatchObject({ limit: 5, filter: { must: [
      { key: 'metadata.tenantId', match: { value: 't' } }, { key: 'metadata.companyId', match: { value: 'empresa-a' } },
    ] } });
  });

  it('itens sem empresa: conta sem apagar; com apply apaga só eles, só nas coleções do sistema', async () => {
    const answers = {
      '/collections': { collections: [{ name: 'dz23_t_support' }, { name: 'dz23_t_vazia' }, { name: 'outro_sistema' }] },
      '/collections/dz23_t_support/points/count': { count: 3 }, '/collections/dz23_t_vazia/points/count': { count: 0 },
    };
    const dry = adapterWith(answers);
    await expect(dry.adapter.forgetUnowned(false)).resolves.toEqual([{ collectionName: 'dz23_t_support', count: 3 }]);
    expect(dry.calls.some((call) => call.path.endsWith('/delete') || call.path.includes('outro_sistema'))).toBe(false);
    const real = adapterWith(answers);
    await real.adapter.forgetUnowned(true);
    expect(real.calls.filter((call) => call.path.endsWith('/delete'))).toEqual([{ path: '/collections/dz23_t_support/points/delete', body: { filter: unowned } }]);
  });
});
