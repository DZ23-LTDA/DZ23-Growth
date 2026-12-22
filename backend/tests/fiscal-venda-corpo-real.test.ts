import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { contractCycleOriginId } from '../api/src/fiscal/origins/contract-origin.reader.js';
import { FocusProviderAdapter } from '../api/src/fiscal/providers/focus/focus-provider.adapter.js';
import { OpenNotasV2Adapter } from '../api/src/fiscal/providers/open-notas/v2/client.js';
import { startFocusNfeSimulator, FOCUS_SIMULATOR_DEFAULT_TOKEN, type FocusNfeSimulator } from '../scripts/simuladores/focus-nfe-simulador.js';
import { startOpenNotasSimulator, type OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import { MATRIZ } from './helpers/fiscal-cenarios.js';
import { SINTETICO_CONNECTION_REF } from './helpers/fiscal-issuance-fakes.js';
import { NFE_RULE, matrizSintetica, salesFiscalHarness } from './helpers/sales-fiscal-harness.js';

import type { FiscalProviderResolver } from '../api/src/fiscal/issuance/index.js';
import type { FiscalEnvironment, FiscalProviderClientV2, ProviderContext } from '../api/src/fiscal/providers/index.js';

/*
 * Ponta a ponta: venda confirmada → prévia (C5) → emissão (D4) com o compositor REAL (rascunho da H1 + identificação) e o
 * adaptador REAL do emissor (open_notas_br v2, padrão; Focus NFe, ponte) contra o simulador local ENDURECIDO. O corpo que
 * chega ao simulador é o traduzido do `dz23-documento-fiscal/1` — nenhum corpo de teste montado à mão. Dados SINTETICOS.
 */
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre do corpo traduzido no teste
const SCOPE = { tenantId: 'tenant-SINTETICO-tradutor', companyId: 'company-SINTETICO-tradutor' };
const CNPJ_MATRIZ = '12345678000195';
const ONB_KEY = 'onb-SINTETICO-chave-tradutor-e2e-01';
const KEY = (suffix: string) => `chave-emissao-tradutor-${suffix}-SINTETICO`;

function resolverFor(client: FiscalProviderClientV2, apiKey: string, environment: FiscalEnvironment = 'simulacao'): FiscalProviderResolver {
  const context = (establishmentId: string): ProviderContext => ({
    ...SCOPE, establishmentId, emitterCnpj: CNPJ_MATRIZ, environment, credential: { apiKey, connectionRef: SINTETICO_CONNECTION_REF },
  });
  return {
    async forIssue(_scope: unknown, input: { establishmentId: string }) {
      return { client, providerId: client.id, environment, context: context(input.establishmentId) };
    },
    async forDocument(_scope: unknown, doc: { environment: FiscalEnvironment; establishmentId: string }) {
      return { client, providerId: client.id, environment: doc.environment, context: context(doc.establishmentId) };
    },
  } as unknown as FiscalProviderResolver;
}

async function harnessWith(providers: FiscalProviderResolver) {
  const h = await salesFiscalHarness(SCOPE, { providers });
  h.establishments.set(MATRIZ, matrizSintetica({ companyId: SCOPE.companyId, stateRegistration: '110042490114', stateRegistrationUf: 'SP' }));
  return h;
}

/** Último corpo que chegou ao simulador num POST deste caminho. */
function lastPost(requests: ReadonlyArray<{ method: string; path: string; body: unknown }>, path: string): Json {
  const found = [...requests].reverse().find((request) => request.method === 'POST' && request.path === path);
  if (!found) throw new Error(`nenhum POST em ${path}`);
  return found.body as Json;
}

describe('venda → NF-e/NFS-e com o corpo real traduzido (open_notas_br v2, simulador endurecido)', () => {
  let simulator: OpenNotasSimulator;
  beforeAll(async () => {
    simulator = await startOpenNotasSimulator({ tenants: [{ apiKey: ONB_KEY, cnpj: CNPJ_MATRIZ }] });
  });
  afterAll(async () => {
    await simulator.close();
  });

  it('venda de 2 produtos → NF-e autorizada no simulador com o corpo traduzido (CNPJ, IE, itens, ICMS e pagamento)', async () => {
    const h = await harnessWith(resolverFor(new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulator.url }), ONB_KEY));
    const sale = await h.sale([{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100000 }, { itemId: h.cadeira.id, quantity: '2', unitPriceCents: 25000 }],
      { ruleId: NFE_RULE });
    const { previewHash } = await h.service.preview(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe' });
    const issued = await h.service.issue(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe', previewHash, idempotencyKey: KEY('nfe') });
    expect(issued.document).toMatchObject({ type: 'nfe', status: 'autorizada', environment: 'simulacao', totals: { documentCents: 150000 } });
    const received = lastPost(simulator.requests, '/v2/nfe/documentos');
    // R27-B0: o corpo é o do contrato publicado pelo emissor.
    expect(received.emitente).toMatchObject({ cnpj: CNPJ_MATRIZ, ie: '110042490114', crt: expect.any(String), codigo_municipio: '3550308', municipio: 'São Paulo', uf: 'SP' });
    expect(received).toMatchObject({ finNFe: '1', tpNF: '1', idDest: '1', natOp: 'Venda de mercadoria SINTETICO' });
    expect(received.destinatario).toMatchObject({ documento: '11222333000181', IE: '110042490114', indIEDest: '1', codigo_municipio: '3550308', uf: 'SP' });
    expect(received.itens.map((item: Json) => [item.cProd, item.uCom, item.ICMS.vICMS_cents])).toEqual([['MESA', 'UN', 18000], ['CAD', 'UN', 9000]]);
    expect(received.total.vNF_cents).toBe(150000);
    expect(received.pag.detPag.reduce((sum: number, item: Json) => sum + item.vPag_cents, 0)).toBe(150000);
  });

  it('venda mista: a NF-e leva só os produtos; a NFS-e municipal (sem emissor no contrato publicado) é recusada antes de sair, com o motivo', async () => {
    const h = await harnessWith(resolverFor(new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulator.url }), ONB_KEY));
    // Sem regra escolhida na venda: a ÚNICA regra vigente de cada modelo.
    const sale = await h.sale([{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100000 }, { itemId: h.suporte.id, quantity: '1', unitPriceCents: 150000 }]);
    const nfe = await h.service.preview(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe' });
    const issuedNfe = await h.service.issue(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe', previewHash: nfe.previewHash, idempotencyKey: KEY('mista-nfe') });
    expect(issuedNfe.document.status).toBe('autorizada');
    expect(lastPost(simulator.requests, '/v2/nfe/documentos').itens).toHaveLength(1);
    const posts = simulator.requests.filter((request) => request.method === 'POST').length;
    const nfse = await h.service.preview(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfse' });
    const issuedNfse = await h.service.issue(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfse', previewHash: nfse.previewHash, idempotencyKey: KEY('mista-nfse') });
    expect(issuedNfse.document).toMatchObject({ type: 'nfse', status: 'erro_envio', rejection: { code: 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE',
      message: expect.stringContaining('NFS-e municipal ainda não tem emissor') } });
    expect(simulator.requests.filter((request) => request.method === 'POST')).toHaveLength(posts);
  });
});

describe('venda → NF-e e NFS-e com o corpo real traduzido (Focus NFe, ponte, simulador endurecido)', () => {
  let simulator: FocusNfeSimulator;
  beforeAll(async () => {
    simulator = await startFocusNfeSimulator();
  });
  afterAll(async () => {
    await simulator.close();
  });
  const focus = () => new FocusProviderAdapter({ simulatorUrl: simulator.url, nodeEnv: 'test',
    cityNames: { nameOf: async (_scope, city) => (city === '3550308' ? 'Sao Paulo' : null) } });

  it('venda de 2 produtos → NF-e autorizada na Focus (simulador) com o corpo próprio da Focus', async () => {
    const h = await harnessWith(resolverFor(focus(), FOCUS_SIMULATOR_DEFAULT_TOKEN));
    const sale = await h.sale([{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100000 }, { itemId: h.cadeira.id, quantity: '2', unitPriceCents: 25000 }],
      { ruleId: NFE_RULE });
    const { previewHash } = await h.service.preview(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe' });
    const issued = await h.service.issue(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe', previewHash, idempotencyKey: KEY('focus-nfe') });
    const document = issued.document.status === 'processando' ? await h.issuance.refresh(h.actor(), issued.document.id) : issued.document;
    expect(document).toMatchObject({ type: 'nfe', status: 'autorizada' });
    const body = lastPost(simulator.requests, '/v2/nfe');
    expect(body).toMatchObject({ cnpj_emitente: CNPJ_MATRIZ, inscricao_estadual_emitente: '110042490114', cnpj_destinatario: '11222333000181',
      municipio_destinatario: 'Sao Paulo', valor_total: '1500.00' });
    expect(body.items.map((item: Json) => [item.codigo_produto, item.icms_valor])).toEqual([['MESA', '180.00'], ['CAD', '90.00']]);
  });

  it('ciclo do contrato (serviço) → NFS-e municipal autorizada na Focus com prestador, tomador e serviço da LC 116', async () => {
    const h = await harnessWith(resolverFor(focus(), FOCUS_SIMULATOR_DEFAULT_TOKEN));
    const { contract, billing } = await h.contractCycle('2026-12');
    const origin = { kind: 'contrato_ciclo' as const, id: contractCycleOriginId(contract.id, billing.id) };
    const { previewHash } = await h.service.preview(h.actor(), origin, { type: 'nfse' });
    const issued = await h.service.issue(h.actor(), origin, { type: 'nfse', previewHash, idempotencyKey: KEY('focus-nfse') });
    const document = issued.document.status === 'processando' ? await h.issuance.refresh(h.actor(), issued.document.id) : issued.document;
    expect(document).toMatchObject({ type: 'nfse', status: 'autorizada' });
    const body = lastPost(simulator.requests, '/v2/nfse');
    expect(body).toMatchObject({ prestador: { cnpj: CNPJ_MATRIZ, inscricao_municipal: '12345' }, tomador: { cnpj: '11222333000181' },
      servico: { item_lista_servico: '0107', valor_servicos: '1500.00', codigo_municipio: '3550308' } });
  });
});
