import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { OpenNotasV2Adapter } from '../api/src/fiscal/providers/open-notas/v2/client.js';
import { OpenNotasReceivedClient } from '../api/src/fiscal/received/index.js';
import { startOpenNotasSimulator, type OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import { CNPJ_SINTETICO } from './fixtures/open-notas/documentos-v2.js';

import type { ProviderContext } from '../api/src/fiscal/providers/index.js';

/*
 * FIX-O9 (item 29): contrato do CORPO da manifestação do destinatário (`POST /v2/recebidos/{chave}/manifestacao`) contra o
 * simulador `open_notas_br` (4680, sem rede real): o que o DZ23 manda (tipo, justificativa só na "não realizada", chave de
 * idempotência no corpo e no cabeçalho, igual) e que a prova devolvida traz a chave da nota e o ambiente — sem eles o DZ23
 * falha fechado (ONB-T28 em planos/open-notas-br-requisitos-dz23.md). Simulação nunca é prova real. Dados SINTETICOS.
 */
const API_KEY = 'onb-SINTETICO-chave-manifestacao-o9-0001';

describe('FIX-O9 (29): corpo da manifestação contra o simulador', () => {
  let simulator: OpenNotasSimulator;
  let accessKey: string;

  beforeAll(async () => {
    simulator = await startOpenNotasSimulator({ tenants: [{ apiKey: API_KEY, cnpj: CNPJ_SINTETICO }] });
    const page = await new OpenNotasReceivedClient({ mode: 'simulador', baseUrl: simulator.url }).listReceivedPage(ctx(), { cursor: null, limit: 10 });
    accessKey = page.items.find((item) => item.model === 'nfe')!.accessKey;
  });

  afterAll(async () => {
    await simulator.close();
  });

  function ctx(): ProviderContext {
    return { tenantId: 'tenant-sintetico', companyId: 'empresa-a', establishmentId: 'estab-a', emitterCnpj: CNPJ_SINTETICO, environment: 'simulacao', credential: { apiKey: API_KEY } };
  }
  const adapter = () => new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulator.url });
  const sent = () => simulator.requests.filter((request) => request.method === 'POST' && request.path === `/v2/recebidos/${accessKey}/manifestacao`).at(-1)!;

  it('ciência: corpo { tipo, idempotencia } (sem justificativa), mesma chave no cabeçalho, prova registrada com a chave da nota', async () => {
    const outcome = await adapter().manifest(ctx(), { accessKey, kind: 'ciencia' });
    expect(outcome.status).toBe('registrado');
    const request = sent();
    const body = request.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['idempotencia', 'tipo']);
    expect(body.tipo).toBe('ciencia');
    expect(body.idempotencia).toMatch(/^man-[0-9a-f]+$/u);
    const header = Object.entries(request.headers).find(([name]) => name.toLowerCase() === 'idempotency-key')?.[1];
    expect(header).toBe(body.idempotencia);
    // A prova que o simulador devolve tem a chave da nota e o ambiente (ONB-T28): é o que o DZ23 confere.
    expect(JSON.stringify(outcome.raw)).toContain(accessKey);
  });

  it('operação não realizada leva a justificativa (aparada); curta demais nem sai', async () => {
    const justification = '  Mercadoria devolvida no ato da entrega SINTETICA.  ';
    const outcome = await adapter().manifest(ctx(), { accessKey, kind: 'nao_realizada', justification });
    expect(['registrado', 'rejeitado', 'situacao_incerta']).toContain(outcome.status);
    expect(sent().body).toMatchObject({ tipo: 'nao_realizada', justificativa: justification.trim() });
    const before = simulator.requests.length;
    await expect(adapter().manifest(ctx(), { accessKey, kind: 'nao_realizada', justification: 'curta' })).rejects.toThrow();
    expect(simulator.requests.length).toBe(before);
  });
});
