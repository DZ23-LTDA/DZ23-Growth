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
 * real: `GET /v2/recebidos` com cursor (NF-e, CT-e como tomador e NFS-e tomada no mesmo cursor), `GET .../xml` com
 * X-Sha256 conferido. Simulação nunca é prova real. Dados SINTÉTICOS.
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
    tenantId: 'tenant-sintetico', companyId: 'empresa-a', establishmentId: 'estab-a', emitterCnpj: CNPJ_SINTETICO, environment: 'simulacao', credential: { apiKey },
  });

  it('pagina pelo cursor e traz os 3 modelos (NF-e, CT-e tomador, NFS-e tomada) normalizados', async () => {
    const first = await client().listReceivedPage(ctx(), { cursor: null, limit: 2 });
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).not.toBeNull();
    const second = await client().listReceivedPage(ctx(), { cursor: first.nextCursor, limit: 2 });
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    expect(second.complete).toBe(true);
    const all = [...first.items, ...second.items];
    expect(all.map((item) => item.model)).toEqual(['nfe', 'cte', 'nfse_nacional']);
    expect(all[0]).toMatchObject({ payloadKind: 'resumo', providerStatus: 'autorizada', totalCents: 123_456, manifestationDeadline: '2027-03-08', issuerCnpj: '11444777000161' });
    expect(all[0]!.accessKey).toMatch(/^\d{44}$/u);
    expect(all[2]!.accessKey).toMatch(/^[0-9A-Z]{50}$/u);
    // O simulador (e o ONB-220 hoje) não informa o destinatário: o DZ23 filtra por ele quando vier.
    expect(all.every((item) => item.recipientCnpj === null)).toBe(true);
    expect(simulator.requests.filter((request) => request.path.startsWith('/v2/recebidos')).every((request) => request.method === 'GET')).toBe(true);
  });

  it('XML recebido com X-Sha256 conferido; chave desconhecida e chave errada recusadas', async () => {
    const page = await client().listReceivedPage(ctx(), { cursor: null, limit: 10 });
    const body = await client().downloadReceivedXml(ctx(), { accessKey: page.items[1]!.accessKey });
    expect(Buffer.from(body).toString('utf8')).toContain(page.items[1]!.accessKey);
    expect(createHash('sha256').update(body).digest('hex')).toMatch(/^[0-9a-f]{64}$/u);
    await expect(client().downloadReceivedXml(ctx(), { accessKey: '1'.repeat(44) })).rejects.toBeInstanceOf(ProviderError);
    await expect(client().listReceivedPage(ctx('chave-que-nao-existe-SINTETICO'), { cursor: null, limit: 10 })).rejects.toMatchObject({ code: 'FISCAL_PROVIDER_CREDENTIAL_REJECTED' });
    await expect(client().listReceivedPage(ctx(), { cursor: 'cursor com espaço', limit: 10 })).rejects.toBeInstanceOf(ProviderError);
  });

  it('captura ponta a ponta com o simulador: 3 recebidas na empresa de um estabelecimento; o XML completo SINTÉTICO do CT-e e da NFS-e é guardado', async () => {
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
    expect(report).toMatchObject({ inserted: 3, ignoredWithoutRecipient: 0, complete: true });
    // FIX-O13 (item 7a): CT-e e NFS-e vêm "completo" e o simulador devolve o XML SINTÉTICO no leiaute do modelo (antes um
    // <docRecebido> de marcação, recusado pela conferência): os dois são guardados.
    expect(report).toMatchObject({ xmlStored: 2, xmlFailed: 0 });
    expect(backend.repository.rows.map((row) => row.model).sort()).toEqual(['cte', 'nfe', 'nfse_nacional']);
  });

  it('FIX-O13 (7a): o XML completo de cada recebida é SINTÉTICO, bem formado, no leiaute do modelo e marcado; a NF-e traz as duplicatas', async () => {
    const page = await client().listReceivedPage(ctx(), { cursor: null, limit: 10 });
    const expectedKind = { nfe: 'nfe', cte: 'cte', nfse_nacional: 'nfse' } as const;
    for (const item of page.items) {
      const body = await client().downloadReceivedXml(ctx(), { accessKey: item.accessKey });
      const inspection = inspectFiscalXml(body);
      expect(inspection, item.model).toMatchObject({ kind: expectedKind[item.model as keyof typeof expectedKind], accessKey: item.accessKey,
        emitterCnpj: item.issuerCnpj, environment: '2', simulated: true });
      expect(Buffer.from(body).toString('utf8'), item.model).not.toContain('docRecebido');
    }
    const nfe = page.items.find((item) => item.model === 'nfe')!;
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
      const first = await own().listReceivedPage(context, { cursor: null, limit: 10 });
      const nfe = first.items.find((item) => item.model === 'nfe')!;
      expect(nfe.payloadKind).toBe('resumo');
      // A ciência (POST /v2/recebidos/{chave}/manifestacao) — como o DZ23 manda.
      const response = await fetch(`${local.url}/v2/recebidos/${nfe.accessKey}/manifestacao`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'idempotency-key': 'ciencia-o13-SINTETICO-0001' },
        body: JSON.stringify({ tipo: 'ciencia', idempotencia: 'ciencia-o13-SINTETICO-0001' }),
      });
      expect(response.status).toBe(201);
      // A distribuição ganha um documento novo (NSU maior): a mesma NF-e, agora completa, com a ciência.
      const again = await own().listReceivedPage(context, { cursor: null, limit: 10 });
      expect(again.items).toHaveLength(4);
      const complete = again.items.at(-1)!;
      expect(complete).toMatchObject({ model: 'nfe', accessKey: nfe.accessKey, payloadKind: 'completo', manifestation: 'ciencia', totalCents: nfe.totalCents });
      expect(complete.nsu > nfe.nsu).toBe(true);
      // O XML que a captura baixa é o completo, com as duplicatas que viram as parcelas da conta a pagar.
      const parcels = readPayableInstallments(await own().downloadReceivedXml(context, { accessKey: nfe.accessKey }));
      expect(parcels.installments.map((row) => row.amountCents)).toEqual([61_728, 61_728]);
    } finally {
      await local.close();
    }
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
