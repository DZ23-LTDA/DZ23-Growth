import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { isLegallyValid } from '../api/src/fiscal/providers/index.js';
import { OpenNotasV2Error } from '../api/src/fiscal/providers/open-notas/index.js';
import { isValidAccessKey } from '../shared/src/fiscal-keys.js';
import { createCteDocumentComposer, createCteOriginReader, transportTaxNotAvailable } from '../api/src/fiscal/transport/index.js';
import { EST_A, cargaInput, osInput, simplificadoInput, syntheticTransportTax, type Tree } from './helpers/transport-fixtures.js';
import { simulatorContext, startTransportSimulator, transportHarness } from './helpers/transport-issuance.js';

import type { OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import type { FiscalDocumentType } from '../api/src/fiscal/issuance/index.js';
import type { TransportServiceInput } from '../api/src/fiscal/transport/index.js';

/*
 * F4-M1 (REQ-F4-105/106/107): teste de CONTRATO do CT-e, CT-e OS e CT-e Simplificado — prestação → serviço de emissão
 * da D4 (origem 'prestacao_transporte') → compositor do CT-e (cálculo SINTETICO no lugar da M2) → adaptador v2 do
 * `open_notas_br` → simulador 4680 (lado do provedor, com as conferências do leiaute do MOC CT-e 4.00 e da NT 2024.002).
 * Simulação: ambiente `simulacao`, autoridade `simulador`, nunca nota válida. Dados SINTETICOS; nenhuma rede real (o
 * serviço real só com OPEN_NOTAS_BR_SANDBOX_URL: aqui não há chamada real).
 */
let simulator: OpenNotasSimulator;
beforeAll(async () => { simulator = await startTransportSimulator(); });
afterAll(async () => { await simulator.close(); });

let seq = 0;
const key = (label: string) => `chave-m1-contrato-${label}-${++seq}-SINTETICO`;
const PREVIEW = 'ab'.repeat(32);

async function issue(input: TransportServiceInput, type: FiscalDocumentType) {
  const harness = transportHarness(simulator);
  const { service } = await harness.services.create(harness.transportCtx, { ...input, idempotencyKey: key('prestacao') });
  const result = await harness.issuance.issue(harness.fiscalCtx(), {
    origin: { kind: 'prestacao_transporte', id: service.id }, type, establishmentId: EST_A, previewHash: PREVIEW, idempotencyKey: key('nota'),
  });
  const post = simulator.requests.filter((request) => request.method === 'POST' && request.path.endsWith('/documentos')).at(-1);
  return { harness, service, document: result.document, post };
}

describe('contrato v2: CT-e, CT-e OS e CT-e Simplificado contra o simulador 4680', () => {
  it('emitir CT-e → autorizada com chave modelo 57 e nProt de 15 dígitos', async () => {
    const { document, post, harness, service } = await issue(cargaInput(), 'cte');
    expect(document.status).toBe('autorizada');
    expect(document.type).toBe('cte');
    expect(document.origin).toEqual({ kind: 'prestacao_transporte', id: service.id });
    expect(isValidAccessKey(document.accessKey!)).toBe(true);
    expect(document.accessKey!.slice(20, 22)).toBe('57');
    expect(document.protocol).toMatch(/^9\d{14}$/u);
    expect(document.environment).toBe('simulacao');
    expect(document.authority).toBe('simulador');
    expect(document.legallyValid).toBe(false);
    expect(post?.path).toBe('/v2/cte/documentos');
    const body = post?.body as Tree;
    expect(body).toMatchObject({ papel_tomador: '0', valor_total: '1200.00', rntrc: '12345678' });
    expect((body as unknown as { chaves_documentos: string[] }).chaves_documentos).toHaveLength(2);
    expect(body.calculo.id).toBe(document.calculationId);
    // A prestação fica "faturada" (nota viva) e não muda mais.
    harness.transport.repository.markLive({ tenantId: harness.transportCtx.tenantId, companyId: harness.transportCtx.companyId }, service.id);
    expect((await harness.services.get(harness.transportCtx, service.id)).status).toBe('faturada');
  });

  it('CT-e OS de pessoas: o emissor exige o TAF e o fretamento, que o DZ23 não guarda → recusada antes de sair, com o motivo (R27-B0)', async () => {
    const { document } = await issue(osInput(), 'cteos');
    expect(document).toMatchObject({ status: 'erro_envio', rejection: { message: expect.stringContaining('fretamento') } });
    expect(simulator.requests.some((request) => request.path === '/v2/cteos/documentos')).toBe(false);
  });

  it('CT-e OS de valores → autorizada com chave modelo 67', async () => {
    const { document, post } = await issue(osInput({ osService: 'transporte_valores' }), 'cteos');
    expect(document.status).toBe('autorizada');
    expect(document.accessKey!.slice(20, 22)).toBe('67');
    expect(document.protocol).toMatch(/^\d{15}$/u);
    expect(post?.path).toBe('/v2/cteos/documentos');
    const body = post?.body as Tree;
    expect(body).toMatchObject({ descricao_servico: 'Fretamento SINTETICO', tipo_servico: '7' });
    expect(body).not.toHaveProperty('carga');
  });

  it('CT-e Simplificado → autorizada (modelo 57, tpCTe 5, uma entrega por destinatário)', async () => {
    const { document, post } = await issue(simplificadoInput(), 'cte_simplificado');
    expect(document.status).toBe('autorizada');
    expect(document.accessKey!.slice(20, 22)).toBe('57');
    expect(post?.path).toBe('/v2/cte-simplificado/documentos');
    const body = post?.body as Tree;
    expect(body).toMatchObject({ tipo_cte: '5', valor_total: '900.01', valor_receber: '900.01' });
    expect((body as unknown as { entregas: unknown[] }).entregas).toHaveLength(2);
  });

  it('...REJ → rejeitada com o motivo da autoridade', async () => {
    const harness = transportHarness(simulator);
    const { service } = await harness.services.create(harness.transportCtx, { ...cargaInput(), idempotencyKey: key('rej') });
    // A referência da D4 é determinística; o sufixo de teste do simulador vai direto ao adaptador com o MESMO documento.
    const scope = { tenantId: harness.transportCtx.tenantId, companyId: harness.transportCtx.companyId };
    const origin = await createCteOriginReader(harness.transport.repository).read(undefined, scope, { kind: 'prestacao_transporte', id: service.id }, { actorId: 'x' });
    const composition = await createCteDocumentComposer({ taxes: syntheticTransportTax() }).compose(undefined, {
      scope, actorId: 'financeiro-1', origin, type: 'cte', purpose: 'normal', establishmentId: EST_A, knownAt: harness.clock.now(),
    });
    const reference = `M1REJ${'0'.repeat(24)}REJ`;
    const outcome = await harness.adapter.issue(simulatorContext(simulator, EST_A), { type: 'cte', reference, document: composition.document });
    expect(outcome.status).toBe('rejeitada');
    expect(outcome.rejection?.code).toBeTruthy();
    expect(outcome.rejection?.message).toBeTruthy();
    expect(isLegallyValid(outcome)).toBe(false);
  });

  it('o provedor recusa o que o leiaute não tem: CT-e sem tomador e CT-e OS sem a descrição do serviço', async () => {
    const harness = transportHarness(simulator);
    const ctx = simulatorContext(simulator, EST_A);
    const base = { calculo: { id: '3f2a9c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b' }, dhEmi: '2026-12-10T12:00:00-03:00', emitente: { CNPJ: '11222333000181' } };
    const noTaker = { ...base, documento: { ide: { CFOP: '5353', tpCTe: '0', modal: '01' }, vPrest: { vTPrest_cents: 1, vRec_cents: 1 }, imp: { ICMS: { ICMS45: { CST: '40' } } },
      infCTeNorm: { infCarga: { proPred: 'x', infQ: [{ cUnid: '01', tpMed: 'PESO', qCarga_dec: '1' }] }, infModal: { rodo: {} } } } };
    const refused = await harness.adapter.issue(ctx, { type: 'cte', reference: `M1NOTOMA${'0'.repeat(23)}1`, document: noTaker }).then(() => null, (error: unknown) => error);
    expect(refused).toBeInstanceOf(OpenNotasV2Error);
    expect(JSON.stringify((refused as OpenNotasV2Error).details)).toContain('ide.toma*');
    const osNoDescription = { ...base, documento: { ide: { CFOP: '5353', modal: '01' }, toma: { xNome: 'Tomador SINTETICO' }, vPrest: { vTPrest_cents: 1, vRec_cents: 1 },
      imp: { ICMS: { ICMS45: { CST: '40' } } }, infCTeNorm: { infServico: {} } } };
    const refusedOs = await harness.adapter.issue(ctx, { type: 'cteos', reference: `M1NODESC${'0'.repeat(23)}1`, document: osNoDescription }).then(() => null, (error: unknown) => error);
    expect(refusedOs).toBeInstanceOf(OpenNotasV2Error);
    expect(JSON.stringify((refusedOs as OpenNotasV2Error).details)).toContain('xDescServ');
  });

  it('sem a M2: a emissão recusa "cálculo do transporte ainda não disponível" e nada chega ao provedor', async () => {
    const harness = transportHarness(simulator, { taxes: transportTaxNotAvailable });
    const { service } = await harness.services.create(harness.transportCtx, { ...cargaInput(), idempotencyKey: key('sem-m2') });
    const before = simulator.requests.length;
    const error = await harness.issuance.issue(harness.fiscalCtx(), {
      origin: { kind: 'prestacao_transporte', id: service.id }, type: 'cte', establishmentId: EST_A, previewHash: PREVIEW, idempotencyKey: key('nota-sem-m2'),
    }).then(() => null, (failure: { code?: string; message?: string }) => failure);
    expect(error?.code).toBe('FISCAL_ENGINE_NOT_READY');
    expect(error?.message).toContain('Cálculo do transporte ainda não disponível');
    expect(simulator.requests.length).toBe(before);
    expect((await harness.backend.repository.list(undefined, { tenantId: harness.transportCtx.tenantId, companyId: harness.transportCtx.companyId }, {})).total).toBe(0);
  });

  it('vendedor "só os seus" não emite a prestação de outra pessoa', async () => {
    const harness = transportHarness(simulator);
    const { service } = await harness.services.create(harness.transportCtx, { ...cargaInput(), idempotencyKey: key('own') });
    const error = await harness.issuance.issue(harness.fiscalCtx({ actorId: 'vendedor-1', ownOnly: true }), {
      origin: { kind: 'prestacao_transporte', id: service.id }, type: 'cte', establishmentId: EST_A, previewHash: PREVIEW, idempotencyKey: key('nota-own'),
    }).then(() => null, (failure: { code?: string }) => failure);
    expect(error?.code).toBe('ACCESS_OWN_ONLY');
  });
});
