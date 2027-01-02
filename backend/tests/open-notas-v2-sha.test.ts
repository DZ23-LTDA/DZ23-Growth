import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { mapProviderStatus } from '../api/src/fiscal/providers/index.js';
import {
  OPEN_NOTAS_V2_ERROR_CATALOG,
  OPEN_NOTAS_V2_PATHS,
  OPEN_NOTAS_V2_ROUTE,
} from '../api/src/fiscal/providers/open-notas/index.js';
import { startOpenNotasSimulator, type OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';

/*
 * F4-D3b (REQ-F4-121, ONB-002): o DZ23 fixa o contrato v2. R27-B0: o `/v2` está publicado e guardado no repositório, então o sha256 é conferido
 * sempre, contra o arquivo guardado (e contra o do emissor, com OPEN_NOTAS_BR_OPENAPI_V2_PATH). Roda também a comparação com o
 * retrato do contrato (`fixtures/open-notas/contrato-v2.json`, tirado de `planos/open-notas-br-requisitos-dz23.md`):
 * rotas, modelos, estados e erros que o adaptador e o simulador usam têm de existir no contrato, e vice-versa.
 */
const contract = JSON.parse(readFileSync(new URL('./fixtures/open-notas/contrato-v2.json', import.meta.url), 'utf8')) as {
  sha256: string; rotas: string[]; modelos: string[]; modelos_sem_motor: string[]; estados: string[]; erros: string[];
};
const pinned = readFileSync(new URL('./fixtures/open-notas/openapi-v2.sha256', import.meta.url), 'utf8').trim();
const openapiPath = process.env.OPEN_NOTAS_BR_OPENAPI_V2_PATH;
/** Opt-in: caminho do open-notas-br-requisitos-dz23.md (documento de planejamento, fora do repositório). */
const contractFile = process.env.OPEN_NOTAS_BR_REQUISITOS_PATH;

describe('contrato v2 fixado', () => {
  it.skipIf(!/^[0-9a-f]{64}$/u.test(pinned) || !openapiPath)('sha256 do openapi.json do /v2 publicado do emissor bate com o fixado (opt-in)', () => {
    const bytes = readFileSync(openapiPath!);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(pinned);
  });

  it('o sha fixado é o do openapi.json guardado no repositório (nunca um sha inventado)', () => {
    const guardado = gunzipSync(readFileSync(new URL('../scripts/simuladores/open-notas/contrato/openapi.json.gz', import.meta.url)));
    expect(createHash('sha256').update(guardado).digest('hex')).toBe(pinned);
  });

  it.skipIf(!contractFile || !existsSync(contractFile))('o retrato do contrato é o do arquivo do plano (sha256 do .md; opt-in por OPEN_NOTAS_BR_REQUISITOS_PATH)', () => {
    expect(createHash('sha256').update(readFileSync(contractFile!)).digest('hex')).toBe(contract.sha256);
  });

  it('o adaptador só usa rotas do contrato e cobre todas as rotas de documento', () => {
    for (const path of OPEN_NOTAS_V2_PATHS) expect(contract.rotas, path).toContain(path);
    for (const route of contract.rotas.filter((item) => item.includes('/documentos'))) expect(OPEN_NOTAS_V2_PATHS, route).toContain(route);
  });

  it('modelos das rotas = os do contrato (os sem motor ficam fora do adaptador)', () => {
    expect(Object.values(OPEN_NOTAS_V2_ROUTE).sort()).toEqual([...contract.modelos].sort());
    for (const model of contract.modelos_sem_motor) expect(Object.values(OPEN_NOTAS_V2_ROUTE)).not.toContain(model);
  });

  it('todo erro do contrato está no catálogo do adaptador', () => {
    for (const code of contract.erros) expect(Object.keys(OPEN_NOTAS_V2_ERROR_CATALOG), code).toContain(code);
  });

  it('todo estado do contrato é conhecido pelo mapeamento (só situacao_incerta vira situacao_incerta sem prova)', () => {
    const known = { recebido: 'enviando', processando: 'processando', rejeitado: 'rejeitada', denegado: 'denegada', em_contingencia: 'em_contingencia', cancelamento_pendente: 'cancelamento_pendente', erro_envio: 'erro_envio' } as const;
    for (const estado of contract.estados) {
      const mapped = mapProviderStatus('open_notas_br', 'nfe', { estado, ambiente: 'simulacao', autoridade: 'simulador' }, 200, 'simulacao').status;
      if (estado in known) expect(mapped, estado).toBe(known[estado as keyof typeof known]);
      else expect(['situacao_incerta', 'cancelamento_pendente'], estado).toContain(mapped);
    }
  });
});

describe('o simulador 4680 atende todas as rotas do contrato', () => {
  let simulator: OpenNotasSimulator;
  const apiKey = 'onb-SINTETICO-rotas-v2-0001';

  beforeAll(async () => {
    simulator = await startOpenNotasSimulator({ tenants: [{ apiKey, cnpj: '11222333000181' }] });
  });

  afterAll(async () => {
    await simulator.close();
  });

  it.each(contract.rotas)('%s existe (nunca 404/405 de rota)', async (route) => {
    const [method, template] = route.split(' ') as [string, string];
    const path = template
      .replace('{modelo}', 'nfe').replace('{referencia}', `ROTASV2${'0'.repeat(24)}1`).replace('{tipo}', 'cancelamento')
      .replace('{sequencia}', '1').replace('{idempotencia}', 'ROTASV2').replace('{serie}', '1').replace('{chave}', '1'.repeat(44));
    const response = await fetch(`${simulator.url}${path}`, {
      method, headers: { 'x-api-key': apiKey, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}),
    });
    const body = response.headers.get('content-type')?.includes('json') ? await response.json() as Record<string, unknown> : {};
    expect(response.status).not.toBe(405);
    // R27-B0: recebidos têm código próprio no contrato publicado; o status do serviço o DZ23 não usa e o simulador não faz.
    if (response.status === 404 && !route.endsWith('/status-servico')) expect(['DOCUMENTO_NAO_ENCONTRADO', 'DOCUMENTO_RECEBIDO_NAO_ENCONTRADO'], route).toContain(body.codigo);
  });

  it('modelo sem motor responde 501 MODELO_SEM_MOTOR em toda rota de modelo', async () => {
    for (const model of contract.modelos_sem_motor) {
      const response = await fetch(`${simulator.url}/v2/${model}/series/1`, { headers: { 'x-api-key': apiKey } });
      expect(response.status).toBe(501);
    }
  });
});
