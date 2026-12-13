import { createServer } from 'node:http';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { OpenNotasV2Adapter } from '../api/src/fiscal/providers/open-notas/index.js';
import { legacyRefreshTargetsOldNote } from '../api/src/plugins/public-fiscal-focus.js';
import { SINTETICO_CNPJ } from './helpers/fiscal-issuance-fakes.js';

import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ProviderContext } from '../api/src/fiscal/providers/index.js';

/*
 * F4-FIX-O22: (P2) o cancelamento pelo open_notas_br v2 sem a chave do evento é recusado ANTES de qualquer envio (falha fechada; o
 * fallback antigo `canc-hash(referência, justificativa)` saiu); (P3) a orientação do 410 da reconsulta antiga só diz "nota do sistema
 * anterior" para a nota antiga visível à pessoa e, se a leitura falhar, cai no caminho padrão. Dados SINTETICOS.
 */
describe('F4-FIX-O22 (P2): cancelamento v2 exige a chave do evento', () => {
  let server: Server;
  let url = '';
  let requests = 0;
  beforeAll(async () => {
    server = createServer((_request, response) => {
      requests += 1;
      response.writeHead(201, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ tipo: 'cancelamento', estado: 'processando' }));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => { await new Promise<void>((done) => server.close(() => done())); });

  const ctx = (): ProviderContext => ({
    tenantId: 'tenant-sintetico', companyId: 'company-sintetico-o22', establishmentId: 'estab-o22', emitterCnpj: SINTETICO_CNPJ, environment: 'simulacao',
    credential: { apiKey: 'onb-SINTETICO-o22-0001', baseUrl: url },
  });
  const request = { type: 'nfe' as const, reference: 'O22CANCELSINT'.padEnd(32, 'X'), justification: 'Pedido SINTETICO cancelado a pedido do cliente' };

  it('sem eventKey (ou vazia) → PEDIDO_INVALIDO e nenhuma chamada ao emissor', async () => {
    const adapter = new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: url });
    for (const req of [request, { ...request, eventKey: '' }]) {
      await expect(adapter.cancel(ctx(), req)).rejects.toMatchObject({ providerCode: 'PEDIDO_INVALIDO' });
    }
    expect(requests).toBe(0);
  });
});

describe('F4-FIX-O22 (P3): orientação do 410 da reconsulta antiga', () => {
  const scope = { tenantId: 'tenant-sintetico', companyId: 'empresa-a' };
  const oldNote = { id: 'nota-antiga', createdBy: 'dono-1' };
  const repository = (found: { id: string; createdBy: string } | null, fail = false) => ({
    findById: async (s: { tenantId: string; companyId: string }) => {
      if (fail) throw new Error('banco fora SINTETICO');
      return s.companyId === 'empresa-a' ? found : null;
    },
  });

  it('nota antiga visível → sim; de OUTRO dono com "só os seus" → não (não revela); outra empresa ou inexistente → não', async () => {
    expect(await legacyRefreshTargetsOldNote(repository(oldNote), scope, 'nota-antiga', { actorId: 'dono-1', ownOnly: false })).toBe(true);
    expect(await legacyRefreshTargetsOldNote(repository(oldNote), scope, 'nota-antiga', { actorId: 'dono-1', ownOnly: true })).toBe(true);
    expect(await legacyRefreshTargetsOldNote(repository(oldNote), scope, 'nota-antiga', { actorId: 'vendedor-1', ownOnly: true })).toBe(false);
    expect(await legacyRefreshTargetsOldNote(repository(oldNote), { ...scope, companyId: 'empresa-b' }, 'nota-antiga', { actorId: 'dono-1', ownOnly: false })).toBe(false);
    expect(await legacyRefreshTargetsOldNote(repository(null), scope, 'nota-antiga', { actorId: 'dono-1', ownOnly: false })).toBe(false);
  });

  it('a leitura do repositório antigo falha → não (o 410 sai com o caminho padrão, nunca 500)', async () => {
    expect(await legacyRefreshTargetsOldNote(repository(oldNote, true), scope, 'nota-antiga', { actorId: 'dono-1', ownOnly: false })).toBe(false);
  });
});
