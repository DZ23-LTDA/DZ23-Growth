import { createHash } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FiscalArchiveService, inMemoryFiscalArchiveBackend } from '../api/src/fiscal/archive/index.js';
import { inspectFiscalXml } from '../api/src/fiscal/archive/xml-inspector.js';
import { readPayableInstallments } from '../api/src/fiscal/received/payable-suggestion.service.js';
import { inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import {
  FiscalReceivedService,
  OpenNotasReceivedClient,
  createOpenNotasReceivedClient,
  inMemoryFiscalReceivedBackend,
  receivedItemFromV2,
} from '../api/src/fiscal/received/index.js';
import { startOpenNotasSimulator, type OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import { CNPJ_SINTETICO } from './fixtures/open-notas/documentos-v2.js';
import { MemoryArchiveStorage } from './helpers/fiscal-archive-fakes.js';

import type { ProviderContext } from '../api/src/fiscal/providers/index.js';
import type { ReceivedSource } from '../api/src/fiscal/received/index.js';

/*
 * F4-F1: contrato das notas recebidas (ONB-220 e ONB-224) contra o simulador `open_notas_br` na 4680 (D3b), sem rede
 * real: `POST /v2/recebidos/sincronizar` (o emissor só busca quando alguém pede), `GET /v2/recebidos` por modelo (NF-e e CT-e como tomador), `GET .../xml` com
 * X-Sha256 conferido. Simulação nunca é prova real. Dados SINTÉTICOS. R27-B0: no contrato publicado o emitente vem em `documento`, o ambiente vai
 * na consulta e o prazo da manifestação não vem (o DZ23 já o conta pela regra legal, `capture.service`). JUNCAO-R27-W1: o emissor de verdade não
 * distribui NFS-e tomada (501), lista só o modelo pedido e guarda uma linha por chave.
 */
const API_KEY = 'onb-SINTETICO-chave-recebidas-f1-0001';

describe('F4-F1: cliente /v2/recebidos contra o simulador 4680', () => {
  let simulator: OpenNotasSimulator;

  beforeAll(async () => {
    simulator = await startOpenNotasSimulator({ tenants: [{ apiKey: API_KEY, cnpj: CNPJ_SINTETICO }] });
  });

  afterAll(async () => {
    await simulator.close();
  });

  const client = () => new OpenNotasReceivedClient({ mode: 'simulador', baseUrl: simulator.url });
  const ctx = (apiKey = API_KEY): ProviderContext => ({
    tenantId: 'tenant-sintetico', companyId: 'empresa-a', establishmentId: 'estab-a', emitterCnpj: CNPJ_SINTETICO, emitterUf: 'GO', environment: 'simulacao', credential: { apiKey },
  });

  it('JUNCAO-R27-W1: antes de mandar buscar, o emissor não tem nada; a busca é por modelo, com o CNPJ do estabelecimento e a UF no CT-e', async () => {
    const empty = await client().listReceivedPage(ctx(), { cursor: null, limit: 10 });
    expect(empty).toMatchObject({ items: [], nextCursor: null, complete: false });
    const sync = await client().synchronize(ctx());
    expect(sync.failures).toEqual([]);
    expect(Date.parse(sync.nextAllowedAt!)).toBeGreaterThan(Date.now());
    const posts = simulator.requests.filter((request) => request.path === '/v2/recebidos/sincronizar');
    expect(posts.map((request) => request.body)).toEqual([
      { modelo: 'nfe', ambiente: 'homologacao', interessado: CNPJ_SINTETICO },
      { modelo: 'cte', ambiente: 'homologacao', interessado: CNPJ_SINTETICO, uf_autor: 'GO' },
    ]);
  });

  it('JUNCAO-R27-W1: a SEFAZ mandou esperar (429) não é erro; sem UF ou com a SEFAZ fora, a falha aparece por modelo e o outro segue', async () => {
    simulator.respondNext(429, { codigo: 'DISTRIBUICAO_EM_ESPERA', proxima_consulta_em: '2099-01-01T12:00:00+00:00', motivo_espera: 'sem_documentos' }, '/v2/recebidos/sincronizar');
    expect(await client().synchronize(ctx())).toEqual({ nextAllowedAt: '2099-01-01T12:00:00.000Z', failures: [] });
    simulator.respondNext(504, { codigo: 'AUTORIZADOR_INACESSIVEL' }, '/v2/recebidos/sincronizar');
    expect((await client().synchronize(ctx())).failures).toEqual([{ model: 'nfe', code: 'FISCAL_PROVIDER_CONNECTION_LOST' }]);
    const { emitterUf: _uf, ...withoutUf } = ctx();
    expect((await client().synchronize(withoutUf)).failures).toEqual([{ model: 'cte', code: 'FISCAL_PROVIDER_REJECTED' }]);
  });

  it('pagina pelo cursor e traz os dois modelos que o emissor distribui (NF-e e CT-e como tomador), normalizados e com o destinatário', async () => {
    await client().synchronize(ctx());
    const first = await client().listReceivedPage(ctx(), { cursor: null, limit: 1 });
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).not.toBeNull();
    const second = await client().listReceivedPage(ctx(), { cursor: first.nextCursor, limit: 1 });
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    expect(second.complete).toBe(true);
    const all = [...first.items, ...second.items];
    expect(all.map((item) => item.model)).toEqual(['nfe', 'cte']);
    expect(all[0]).toMatchObject({ payloadKind: 'resumo', providerStatus: 'autorizada', totalCents: 123_456, manifestationDeadline: '2027-03-08', issuerCnpj: '11444777000161' });
    expect(all[0]!.accessKey).toMatch(/^\d{44}$/u);
    // A consulta leva o CNPJ do estabelecimento (`interessado`): é ele o destinatário de tudo o que volta.
    expect(all.every((item) => item.recipientCnpj === CNPJ_SINTETICO)).toBe(true);
    const pedidos = simulator.requests.filter((request) => request.path === '/v2/recebidos');
    expect(pedidos.every((request) => request.method === 'GET' && request.query.ambiente === 'homologacao' && request.query.interessado === CNPJ_SINTETICO && ['nfe', 'cte'].includes(request.query.modelo!))).toBe(true);
    // O fim da fila não vira começo do CT-e: a próxima rodada volta à NF-e.
    expect(second.resumeCursor).toMatch(/~nfe\.0\.1$/u);
    expect((await client().listReceivedPage(ctx(), { cursor: second.resumeCursor!, limit: 10 })).items.map((item) => item.model)).toEqual(['nfe']);
  });

  /** Busca e lê as duas filas até o fim. */
  async function everything(from: OpenNotasReceivedClient, context: ProviderContext) {
    await from.synchronize(context);
    const items = [];
    let cursor: string | null = null;
    do {
      const page = await from.listReceivedPage(context, { cursor, limit: 10 });
      items.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor !== null);
    return items;
  }

  it('XML recebido com X-Sha256 conferido; chave desconhecida e chave errada recusadas', async () => {
    const items = await everything(client(), ctx());
    const body = await client().downloadReceivedXml(ctx(), { accessKey: items[1]!.accessKey });
    expect(Buffer.from(body).toString('utf8')).toContain(items[1]!.accessKey);
    expect(createHash('sha256').update(body).digest('hex')).toMatch(/^[0-9a-f]{64}$/u);
    await expect(client().downloadReceivedXml(ctx(), { accessKey: '1'.repeat(44) })).rejects.toBeInstanceOf(ProviderError);
    await expect(client().listReceivedPage(ctx('chave-que-nao-existe-SINTETICO'), { cursor: null, limit: 10 })).rejects.toMatchObject({ code: 'FISCAL_PROVIDER_CREDENTIAL_REJECTED' });
    await expect(client().listReceivedPage(ctx(), { cursor: 'cursor com espaço', limit: 10 })).rejects.toBeInstanceOf(ProviderError);
  });

  it('captura ponta a ponta com o simulador: NF-e e CT-e recebidos; o XML completo SINTÉTICO do CT-e é guardado', async () => {
    const scope = { tenantId: 'tenant-sintetico', companyId: 'empresa-a' };
    const establishment = { ...scope, id: '11111111-1111-4111-8111-111111111111', cnpj: CNPJ_SINTETICO, isHeadOffice: true, active: true };
    const clock = { now: () => new Date('2026-12-10T15:00:00.000Z') };
    const archiveBackend = inMemoryFiscalArchiveBackend({ issuance: inMemoryFiscalIssuanceBackend(), establishments: {} });
    const backend = inMemoryFiscalReceivedBackend({ establishments: [establishment], archive: archiveBackend.repository });
    const archive = new FiscalArchiveService({ backend: archiveBackend, storage: new MemoryArchiveStorage(clock), clock, received: backend.archivePort });
    const source: ReceivedSource = {
      async resolve(_scope, item) {
        return { client: client(), providerId: 'open_notas_br', environment: 'simulacao', context: { ...ctx(), establishmentId: item.id } };
      },
    };
    const service = new FiscalReceivedService({ backend, source, archive, clock });
    const report = await service.capture({ ...scope, actorId: 'comprador-1', actorKind: 'pessoa', audit: async () => undefined }, establishment.id);
    expect(report).toMatchObject({ inserted: 2, ignoredWithoutRecipient: 0, complete: true });
    // FIX-O13 (item 7a): o CT-e vem "completo" e o simulador devolve o XML SINTÉTICO no leiaute do modelo (antes um <docRecebido> de
    // marcação, recusado pela conferência): é guardado. A NFS-e tomada não vem: o emissor não a distribui.
    expect(report).toMatchObject({ xmlStored: 1, xmlFailed: 0 });
    expect(backend.repository.rows.map((row) => row.model).sort()).toEqual(['cte', 'nfe']);
  });

  it('JUNCAO-R27-W1: a busca de um modelo falhou: o que já tinha é gravado, a captura termina em erro e volta com o recuo', async () => {
    const scope = { tenantId: 'tenant-sintetico', companyId: 'empresa-a' };
    const establishment = { ...scope, id: '11111111-1111-4111-8111-111111111111', cnpj: CNPJ_SINTETICO, isHeadOffice: true, active: true };
    const clock = { now: () => new Date('2026-12-10T15:00:00.000Z') };
    const archiveBackend = inMemoryFiscalArchiveBackend({ issuance: inMemoryFiscalIssuanceBackend(), establishments: {} });
    const backend = inMemoryFiscalReceivedBackend({ establishments: [establishment], archive: archiveBackend.repository });
    const archive = new FiscalArchiveService({ backend: archiveBackend, storage: new MemoryArchiveStorage(clock), clock, received: backend.archivePort });
    const { emitterUf: _uf, ...withoutUf } = ctx();
    const source: ReceivedSource = { resolve: async (_scope, item) => ({ client: client(), providerId: 'open_notas_br', environment: 'simulacao', context: { ...withoutUf, establishmentId: item.id } }) };
    const service = new FiscalReceivedService({ backend, source, archive, clock });
    await expect(service.capture({ ...scope, actorId: 'comprador-1', actorKind: 'pessoa', audit: async () => undefined }, establishment.id)).rejects.toMatchObject({ code: 'FISCAL_RECEIVED_SOURCE_UNAVAILABLE' });
    expect(backend.repository.rows.map((row) => row.model)).toContain('nfe');
    const cursor = await backend.transaction(scope, (tx) => backend.repository.findCursor(tx, scope, establishment.id));
    expect(cursor).toMatchObject({ lastErrorCode: 'FISCAL_PROVIDER_REJECTED', nextAllowedAt: '2026-12-10T15:05:00.000Z' });
  });

  it('FIX-O13 (7a): o XML completo de cada recebida é SINTÉTICO, bem formado, no leiaute do modelo e marcado; a NF-e traz as duplicatas', async () => {
    const items = await everything(client(), ctx());
    expect(items).toHaveLength(2);
    const expectedKind = { nfe: 'nfe', cte: 'cte', nfse_nacional: 'nfse' } as const;
    for (const item of items) {
      const body = await client().downloadReceivedXml(ctx(), { accessKey: item.accessKey });
      const inspection = inspectFiscalXml(body);
      expect(inspection, item.model).toMatchObject({ kind: expectedKind[item.model as keyof typeof expectedKind], accessKey: item.accessKey,
        emitterCnpj: item.issuerCnpj, environment: '2', simulated: true });
      expect(Buffer.from(body).toString('utf8'), item.model).not.toContain('docRecebido');
    }
    const nfe = items.find((item) => item.model === 'nfe')!;
    const parcels = readPayableInstallments(await client().downloadReceivedXml(ctx(), { accessKey: nfe.accessKey }));
    expect(parcels.valid).toBe(true);
    expect(parcels.installments).toEqual([{ number: '001', dueDate: '2027-01-07', amountCents: 61_728 }, { number: '002', dueDate: '2027-02-06', amountCents: 61_728 }]);
    expect(parcels.installments.reduce((sum, row) => sum + row.amountCents, 0)).toBe(nfe.totalCents);
  });

  it('FIX-O13 (7a): depois da ciência, a distribuição traz a NF-e COMPLETA num NSU novo (como a SEFAZ) e a captura guarda o XML com as duplicatas', async () => {
    const apiKey = 'onb-SINTETICO-chave-recebidas-o13-0002';
    const local = await startOpenNotasSimulator({ tenants: [{ apiKey, cnpj: CNPJ_SINTETICO }] });
    try {
      const own = () => new OpenNotasReceivedClient({ mode: 'simulador', baseUrl: local.url });
      const context: ProviderContext = { ...ctx(apiKey) };
      const first = await everything(own(), context);
      const nfe = first.find((item) => item.model === 'nfe')!;
      expect(nfe.payloadKind).toBe('resumo');
      // A ciência (POST /v2/recebidos/{chave}/manifestacao) — como o DZ23 manda.
      const response = await fetch(`${local.url}/v2/recebidos/${nfe.accessKey}/manifestacao`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'idempotency-key': 'ciencia-o13-SINTETICO-0001' },
        body: JSON.stringify({ tipo: 'ciencia' }),
      });
      expect(response.status).toBe(200);
      // A distribuição ganha um documento novo (NSU maior): a mesma NF-e, agora completa, com a ciência.
      // Uma linha por chave: a nota passa de resumo a completa; não vira outra.
      const again = await everything(own(), context);
      expect(again).toHaveLength(2);
      const complete = again.find((item) => item.model === 'nfe')!;
      expect(complete).toMatchObject({ model: 'nfe', accessKey: nfe.accessKey, payloadKind: 'completo', manifestation: 'ciencia', totalCents: nfe.totalCents });
      expect(complete.nsu > nfe.nsu).toBe(true);
      // O XML que a captura baixa é o completo, com as duplicatas que viram as parcelas da conta a pagar.
      const parcels = readPayableInstallments(await own().downloadReceivedXml(context, { accessKey: nfe.accessKey }));
      expect(parcels.installments.map((row) => row.amountCents)).toEqual([61_728, 61_728]);
    } finally {
      await local.close();
    }
  });

  it('R27-B0: o emitente do contrato publicado vem em `documento`', () => {
    expect(receivedItemFromV2({ modelo: 'nfe', chave: '1'.repeat(44), emitente: { documento: '11444777000161', nome: 'Fornecedor SINTETICO' } })).toMatchObject({ issuerCnpj: '11444777000161' });
  });

  it('normalização: item sem chave/emitente/modelo é descartado; destinatário e manifestação lidos quando vierem', () => {
    expect(receivedItemFromV2({ modelo: 'nfe', chave: '', emitente: { CNPJ: '11444777000161' } })).toBeNull();
    expect(receivedItemFromV2({ modelo: 'mdfe', chave: '1'.repeat(44), emitente: { CNPJ: '11444777000161' } })).toBeNull();
    const item = receivedItemFromV2({
      modelo: 'nfe', chave: '1'.repeat(44), nsu: '000000000000201', emitente: { CNPJ: '11.444.777/0001-61', nome: ' Fornecedor SINTETICO ' },
      destinatario: { CNPJ: '12.345.678/0002-76' }, emissao: '2026-12-08T09:00:00-03:00', valor_cents: 500, situacao: 'cancelada', tipo: 'completo',
      manifestacao: 'ciencia', prazo_manifestacao: '2027-03-08',
    });
    expect(item).toEqual({
      model: 'nfe', accessKey: '1'.repeat(44), nsu: '000000000000201', issuerCnpj: '11444777000161', issuerName: 'Fornecedor SINTETICO',
      recipientCnpj: '12345678000276', issuedAt: '2026-12-08T12:00:00.000Z', totalCents: 500, providerStatus: 'cancelada', payloadKind: 'completo',
      manifestation: 'ciencia', manifestationDeadline: '2027-03-08',
    });
  });

  it('fábrica: OPEN_NOTAS_BR_MODE=none → null; simulador recusado em produção', () => {
    expect(createOpenNotasReceivedClient({ NODE_ENV: 'development', OPEN_NOTAS_BR_MODE: 'none' })).toBeNull();
    expect(() => createOpenNotasReceivedClient({ NODE_ENV: 'production', OPEN_NOTAS_BR_MODE: 'simulador' })).toThrow('OPEN_NOTAS_BR_SIMULATOR_FORBIDDEN_IN_PRODUCTION');
    expect(createOpenNotasReceivedClient({ NODE_ENV: 'development', OPEN_NOTAS_BR_MODE: 'simulador' })).toBeInstanceOf(OpenNotasReceivedClient);
  });
});
