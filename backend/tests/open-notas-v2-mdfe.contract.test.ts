import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { isValidAccessKey } from '../shared/src/fiscal-keys.js';
import { OpenNotasV2Adapter } from '../api/src/fiscal/providers/open-notas/index.js';
import { brasiliaDate, createMdfeOriginReader, mdfePreviewHash, previewMdfeIssue } from '../api/src/fiscal/manifest/index.js';
import { startOpenNotasSimulator, type OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import { mdfe as modeloSimulado } from '../scripts/simuladores/open-notas/modelos/mdfe.js';
import { APARECIDA, CNPJ_EMITENTE, COMPANY_A, CPF_2, GOIANIA, NFE_1, TENANT, cargaPropriaInput, carregamentoPosteriorInput, fiscalCtx, manifestCtx, mdfeHarness, seedFleet } from './helpers/manifest-fixtures.js';

import type { FiscalProviderResolver } from '../api/src/fiscal/issuance/index.js';
import type { MdfeOriginPayload } from '../api/src/fiscal/manifest/index.js';
import type { ProviderContext } from '../api/src/fiscal/providers/index.js';

/*
 * F4-M3 (REQ-F4-109): teste de CONTRATO do MDF-e — manifesto → serviço de emissão da D4 (origem 'manifesto') → leitor
 * de origem e compositor da M3 (sem tributo) → adaptador v2 do `open_notas_br` → simulador 4680 (lado do provedor, com os
 * campos 1-1 do leiaute do MOC MDF-e 3.00b e a regra F51) → eventos 110114 e 110112 pela porta `registerEvent`.
 * Simulação: ambiente `simulacao`, autoridade `simulador`, nunca nota válida. Dados SINTETICOS; nenhuma rede real.
 */
const API_KEY = 'onb-SINTETICO-chave-m3-mdfe-0001';
const scope = { tenantId: TENANT, companyId: COMPANY_A };
let simulator: OpenNotasSimulator;
// Dia fixo para o serviço e para o simulador: o contrato não depende do dia em que o teste roda.
beforeAll(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-15T15:00:00.000Z') }); });
afterAll(() => { vi.useRealTimers(); });
beforeAll(async () => { simulator = await startOpenNotasSimulator({ tenants: [{ apiKey: API_KEY, cnpj: CNPJ_EMITENTE }] }); });
afterAll(async () => { await simulator.close(); });

function context(establishmentId: string): ProviderContext {
  return { tenantId: TENANT, companyId: COMPANY_A, establishmentId, emitterCnpj: CNPJ_EMITENTE, environment: 'simulacao', credential: { apiKey: API_KEY, baseUrl: simulator.url } };
}

function simulatorHarness() {
  const adapter = new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulator.url });
  const providers: FiscalProviderResolver = {
    async forIssue(_scope, input) { return { client: adapter, providerId: 'open_notas_br', environment: 'simulacao', context: context(input.establishmentId) }; },
    async forDocument(_scope, doc) { return { client: adapter, providerId: 'open_notas_br', environment: doc.environment, context: context(doc.establishmentId) }; },
  };
  return { adapter, ...mdfeHarness({ providers, now: new Date() }) };
}

let seq = 0;
async function issueMdfe(harness: ReturnType<typeof simulatorHarness>) {
  const fleet = await seedFleet(harness.manifests);
  const { manifest } = await harness.service.create(manifestCtx(), {
    ...cargaPropriaInput({ tractor: fleet.tractor.id, driver: fleet.driver1.id }, { factDate: brasiliaDate(new Date()) }),
    idempotencyKey: `manifesto-contrato-${++seq}-SINTETICO`,
  });
  const origin = await createMdfeOriginReader(harness.manifests).read(undefined, scope, { kind: 'manifesto', id: manifest.id }, { actorId: 'x' });
  const { document } = await harness.issuance.issue(fiscalCtx(), {
    origin: { kind: 'manifesto', id: manifest.id }, type: 'mdfe', establishmentId: manifest.establishmentId,
    previewHash: mdfePreviewHash(origin.payload as unknown as MdfeOriginPayload), idempotencyKey: `emissao-contrato-${seq}-SINTETICO`,
  });
  return { fleet, manifest, document };
}

describe('contrato v2: MDF-e contra o simulador 4680', () => {
  it('emitir MDF-e → autorizado com chave modelo 58, nProt de 15 dígitos e corpo sem tributo', async () => {
    const harness = simulatorHarness();
    const { document } = await issueMdfe(harness);
    expect(document.status).toBe('autorizada');
    expect(document.type).toBe('mdfe');
    expect(isValidAccessKey(document.accessKey!)).toBe(true);
    expect(document.accessKey!.slice(20, 22)).toBe('58');
    expect(document.protocol).toMatch(/^9\d{14}$/u);
    expect(document).toMatchObject({ environment: 'simulacao', authority: 'simulador', legallyValid: false });
    const post = simulator.requests.filter((request) => request.method === 'POST' && request.path === '/v2/mdfe/documentos').at(-1);
    // R27-B0: no contrato publicado o emissor conta as notas e só recebe o peso em kg.
    const body = post?.body as { valor_carga: string; peso: string; descargas: Array<{ chaves_nfe: string[] }> };
    expect(body).toMatchObject({ valor_carga: '15000.00', peso: '12500.5000' });
    expect(body.descargas.flatMap((item) => item.chaves_nfe)).toHaveLength(2);
    expect(JSON.stringify(body)).not.toMatch(/"(imp|icms|ibscbs)"/iu);
    expect(JSON.stringify(body.descargas)).toContain(NFE_1);
  });

  it('incluir condutor (110114) → evento registrado com protocolo; encerrar (110112) → encerrado com protocolo; consulta = encerrado', async () => {
    const harness = simulatorHarness();
    const { document, fleet } = await issueMdfe(harness);
    const driverPreview = await harness.events.previewAddDriver(fiscalCtx(), document.id, { driverId: fleet.driver2.id });
    const added = await harness.events.addDriver(fiscalCtx(), document.id, { driverId: fleet.driver2.id, previewHash: driverPreview.previewHash, idempotencyKey: 'contrato-incluir-condutor-SINTETICO' });
    expect(added.event).toMatchObject({ kind: 'inclusao_condutor', result: 'registrado' });
    expect(added.event.protocol).toMatch(/^9\d{14}$/u);
    const sent = simulator.requests.filter((request) => request.method === 'POST' && request.path.endsWith('/eventos')).at(-1);
    expect(sent?.body).toMatchObject({ tipo: 'inclusao_condutor', dados: { cpf: CPF_2 } });

    const today = brasiliaDate(new Date());
    const input = { uf: 'GO', cityIbge: APARECIDA, closedOn: today };
    const preview = await harness.events.previewClose(fiscalCtx(), document.id, input);
    const closed = await harness.events.close(fiscalCtx(), document.id, { ...input, previewHash: preview.previewHash, idempotencyKey: 'contrato-encerrar-SINTETICO' });
    expect(closed.closure.state).toBe('encerrado');
    expect(closed.event).toMatchObject({ kind: 'encerramento', result: 'registrado' });
    // Do lado do provedor: o documento passa a "encerrado" com a prova do evento 110112.
    const consulted = await harness.adapter.consult(context(document.establishmentId), { type: 'mdfe', reference: document.reference });
    expect(consulted.status).toBe('autorizada');
    expect(consulted.providerStatus).toBe('encerrado');
    // Encerrado não recebe condutor: o DZ23 recusa antes; e o provedor também recusa direto.
    const direct = await harness.adapter.registerEvent(context(document.establishmentId), {
      type: 'mdfe', reference: document.reference, kind: 'inclusao_condutor', idempotencyKey: 'contrato-condutor-depois-SINTETICO', data: { xNome: 'Condutor SINTETICO', CPF: CPF_2 },
    }).then(() => null, (error: { code?: string }) => error);
    expect(direct?.code).toBeTruthy();
  });

  it('carregamento posterior: o emissor ainda não faz → recusado antes de sair, com o motivo (R27-B0; antes o nosso simulador aceitava)', async () => {
    const harness = simulatorHarness();
    const fleet = await seedFleet(harness.manifests);
    const today = brasiliaDate(new Date());
    const { manifest } = await harness.service.create(manifestCtx(), {
      ...carregamentoPosteriorInput({ tractor: fleet.tractor.id, driver: fleet.driver1.id }, { factDate: today }), idempotencyKey: `manifesto-contrato-${++seq}-SINTETICO`,
    });
    const preview = await previewMdfeIssue(harness.manifests, manifestCtx(), manifest.id);
    const before = simulator.requests.length;
    const { document } = await harness.issuance.issue(fiscalCtx(), {
      origin: preview.origin, type: 'mdfe', establishmentId: preview.establishmentId, previewHash: preview.previewHash, idempotencyKey: `emissao-contrato-${seq}-SINTETICO`,
    });
    expect(document).toMatchObject({ status: 'erro_envio', rejection: { message: expect.stringContaining('carregamento posterior') } });
    expect(simulator.requests.length).toBe(before);
  });

  it('inclusão de DF-e (110115) → evento com protocolo, nos nomes do contrato → encerramento', async () => {
    // O evento é do MDF-e com carregamento posterior, que o emissor ainda não faz: aqui vai direto ao adaptador, com os dados que o serviço monta.
    const harness = simulatorHarness();
    const { document } = await issueMdfe(harness);
    const today = brasiliaDate(new Date());
    const added = await harness.adapter.registerEvent(context(document.establishmentId), {
      type: 'mdfe', reference: document.reference, kind: 'inclusao_dfe', idempotencyKey: 'contrato-incluir-dfe-SINTETICO',
      data: { nProt: document.protocol, cMunCarrega: APARECIDA, xMunCarrega: 'Aparecida de Goiania', infDoc: [{ cMunDescarga: GOIANIA, xMunDescarga: 'Goiania', chNFe: NFE_1 }] },
    });
    expect(added.status).toBe('registrado');
    expect(added.protocol).toMatch(/^9\d{14}$/u);
    const sent = simulator.requests.filter((request) => request.method === 'POST' && request.path.endsWith('/eventos')).at(-1);
    expect(sent?.body).toMatchObject({ tipo: 'inclusao_dfe', dados: { municipio_carregamento_ibge: APARECIDA, documentos: [{ municipio_descarga_ibge: GOIANIA, chave_nfe: NFE_1 }] } });
    const close = { uf: 'GO', cityIbge: GOIANIA, closedOn: today };
    const closePreview = await harness.events.previewClose(fiscalCtx(), document.id, close);
    const closed = await harness.events.close(fiscalCtx(), document.id, { ...close, previewHash: closePreview.previewHash, idempotencyKey: 'contrato-encerrar-dfe-SINTETICO' });
    expect(closed.closure.state).toBe('encerrado');
  });

  it('MDF-e não tem inutilização no contrato nem no simulador', () => {
    const adapter = new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: 'http://127.0.0.1:4680' });
    expect(adapter.capabilities().byModel.mdfe?.voidNumbers.available).toBe(false);
    expect(adapter.capabilities().byModel.mdfe?.events).toEqual(expect.arrayContaining(['encerramento', 'inclusao_condutor']));
    expect(modeloSimulado.servicosDeNumero).toBe(false);
  });
});
