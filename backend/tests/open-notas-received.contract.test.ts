import { createHash } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FiscalArchiveService, inMemoryFiscalArchiveBackend } from '../api/src/fiscal/archive/index.js';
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

  it('captura ponta a ponta com o simulador: 3 recebidas na empresa de um estabelecimento; o XML do simulador não prova a nota e não é guardado', async () => {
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
    // CT-e e NFS-e vêm "completo" no simulador, mas o XML dele (docRecebido) não traz a prova do leiaute: fica sem guardar.
    expect(report).toMatchObject({ xmlStored: 0, xmlFailed: 2 });
    expect(backend.repository.rows.map((row) => row.model).sort()).toEqual(['cte', 'nfe', 'nfse_nacional']);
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
