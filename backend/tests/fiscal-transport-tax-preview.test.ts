import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { taxOf } from '../shared/src/fiscal-math.js';
import { FiscalProfileError } from '../api/src/fiscal/profile/fiscal-profile.types.js';
import { defaultOperationRuleId } from '../api/src/fiscal/profile/operation-rule.service.js';
import { buildTaxCalculationSnapshot } from '../api/src/fiscal/tax-engine/index.js';
import { FiscalPreviewError } from '../api/src/fiscal/tax-engine/preview.service.js';
import { TransportTaxPreviewService, createTransportTaxPort } from '../api/src/fiscal/tax-engine/transport/index.js';
import { createTaxRuleResolver } from '../api/src/fiscal/tax-rules/index.js';
import { createCteOriginReader } from '../api/src/fiscal/transport/index.js';
import { CATALOG_RECORDED_AT, SOURCE_SINTETICO, catalogEntries, catalogRepository, officialCodeLookup, profileFor } from './helpers/fiscal-cenarios.js';
import { startTransportSimulator, transportHarness } from './helpers/transport-issuance.js';
import { COMPANY_A, EST_A, TENANT, cargaInput, osInput, simplificadoInput } from './helpers/transport-fixtures.js';
import { transportOperation } from './helpers/transport-tax-fixtures.js';

import type { OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import type { FiscalPreviewContext } from '../api/src/fiscal/tax-engine/preview.service.js';
import type { InMemoryTaxRuleRepository } from '../api/src/fiscal/tax-rules/index.js';
import type { CteOriginPayload, TransportServiceInput } from '../api/src/fiscal/transport/index.js';
import type { Tree } from './helpers/transport-fixtures.js';

/*
 * F4-M2: a prestação de transporte ganha prévia de impostos igual à da venda (C5) e a emissão do CT-e (D4 + compositor da
 * M1) usa o MESMO cálculo pela porta `TransportTaxPort` → o mesmo previewHash. Sem banco e sem rede real: prestação em
 * memória, simulador 4680 local, catálogo real (`nacionais.json` + `reforma.json`), tabelas oficiais, regra interna SINTETICO.
 */

const OWNER = { tenantId: TENANT, companyId: COMPANY_A };
const NOW = new Date('2026-12-10T15:00:00.000Z');

function companyRule(id: string, ratePpm: number, repository: InMemoryTaxRuleRepository, at: Date = CATALOG_RECORDED_AT) {
  repository.record(id, {
    taxKind: 'icms', scope: { kind: 'empresa', companyId: COMPANY_A }, match: { ufOrigin: 'GO', ufDestination: 'GO' }, ratePpm, baseReductionPpm: 0,
    mvaPpm: null, cst: null, csosn: null, cstIbsCbs: null, validFrom: '2026-01-01', validTo: null, source: SOURCE_SINTETICO, scenarios: ['SINTETICO-m2'],
  }, at, OWNER);
}

function context(): FiscalPreviewContext {
  return {
    async establishment(_scope, id) {
      return id === EST_A ? { id: EST_A, uf: 'GO', cityIbge: '5208707', active: true } : null;
    },
    async profileAt(_scope, id) {
      return profileFor(id);
    },
    async operationRuleAt(scope, ruleId) {
      if (ruleId !== defaultOperationRuleId(scope, 'prestacao_transporte')) throw new FiscalProfileError('FISCAL_OPERATION_RULE_NOT_FOUND');
      return transportOperation({ id: ruleId });
    },
  };
}

function previewService(repository: InMemoryTaxRuleRepository, clock: Date = NOW) {
  return new TransportTaxPreviewService({
    context: context(),
    resolver: createTaxRuleResolver({ repository, clock: { now: () => clock } }),
    codes: () => officialCodeLookup(),
    clock: { now: () => clock },
  });
}

function repositoryWithGo(rate = 170_000) {
  const repository = catalogRepository();
  companyRule('empresa.icms.interna.go.SINTETICO', rate, repository);
  return repository;
}

let simulator: OpenNotasSimulator;
beforeAll(async () => { simulator = await startTransportSimulator(); });
afterAll(async () => { await simulator.close(); });

let seq = 0;
const key = (label: string) => `chave-m2-previa-${label}-${++seq}-SINTETICO`;

async function payloadOf(harness: ReturnType<typeof transportHarness>, input: TransportServiceInput) {
  const { service } = await harness.services.create(harness.transportCtx, { ...input, idempotencyKey: key('prestacao') });
  const origin = await createCteOriginReader(harness.transport.repository).read(null, OWNER, { kind: 'prestacao_transporte', id: service.id }, { actorId: 'x' });
  return { service, payload: origin.payload as unknown as CteOriginPayload };
}

describe('F4-M2: prévia de impostos da prestação de transporte', () => {
  it('carga GO→GO: ICMS00 pela alíquota interna da empresa, IBS/CBS do ano-teste, fonte de cada regra e previewHash', async () => {
    const harness = transportHarness(simulator);
    const { payload } = await payloadOf(harness, cargaInput());
    const preview = await previewService(repositoryWithGo()).preview(OWNER, payload);
    expect(preview.model).toBe('cte');
    expect(preview.previewHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(preview.result.icms.xml).toEqual({ ICMS00: { CST: '00', vBC_cents: 120_000, pICMS_ppm: 170_000, vICMS_cents: taxOf(120_000, 170_000) } });
    const cbs = preview.rules.find((rule) => rule.id === 'nacional.cbs.ano-teste-2026')!;
    expect(cbs.source).toMatchObject({ kind: 'catalogo', status: 'oficial', url: 'https://www.planalto.gov.br/ccivil_03/leis/lcp/lcp214.htm' });
    expect(cbs.source.documentSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(preview.rules.find((rule) => rule.id === 'empresa.icms.interna.go.SINTETICO')?.source).toMatchObject({ kind: 'empresa', status: 'configurada_empresa' });
    expect(preview.result.ibsCbs.parts[0]!.xml).toMatchObject({ CST: '000', cClassTrib: '000001' });
  });

  it('mesmo insumo em outro instante → mesmo previewHash; regra corrigida depois → hash novo', async () => {
    const harness = transportHarness(simulator);
    const { payload } = await payloadOf(harness, cargaInput());
    const repository = repositoryWithGo();
    const later = new Date('2026-12-20T00:00:00.000Z');
    const service = previewService(repository, later);
    const first = await service.preview(OWNER, payload, { knownAt: NOW });
    const again = await service.preview(OWNER, payload, { knownAt: new Date('2026-12-10T18:00:00.000Z') });
    expect(again.previewHash).toBe(first.previewHash);
    companyRule('empresa.icms.interna.go.SINTETICO', 190_000, repository, new Date('2026-12-15T00:00:00.000Z'));
    const changed = await service.preview(OWNER, payload, { knownAt: later });
    expect(changed.result.icms.pICMS_ppm).toBe(190_000);
    expect(changed.previewHash).not.toBe(first.previewHash);
    expect((await service.preview(OWNER, payload, { knownAt: NOW })).previewHash).toBe(first.previewHash);
  });

  it('sem regra interna da empresa → 422 TAX_CALCULATION_GAPS com o que falta; knownAt no futuro → recusa', async () => {
    const harness = transportHarness(simulator);
    const { payload } = await payloadOf(harness, cargaInput());
    const error = await previewService(catalogRepository()).preview(OWNER, payload).then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(FiscalPreviewError);
    expect((error as FiscalPreviewError).statusCode).toBe(422);
    expect(JSON.stringify((error as FiscalPreviewError).details)).toContain('Cadastre a alíquota interna de ICMS de GO');
    await expect(previewService(repositoryWithGo()).preview(OWNER, payload, { knownAt: new Date('2027-01-01T00:00:00.000Z') })).rejects.toThrow(/futuro/u);
  });

  it('a prévia usa as regras do catálogo real (nenhuma alíquota legal escrita no teste)', () => {
    const ids = catalogEntries().map((rule) => rule.id);
    expect(ids).toContain('nacional.icms.interestadual.geral');
    expect(ids).toContain('nacional.cbs.ano-teste-2026');
  });
});

type Reforma = { valores: { cbs: { valor: string } } };

describe('F4-M2: emissão do CT-e com o cálculo do transporte (porta da M1, simulador 4680)', () => {
  it('CT-e: prévia → emissão com o MESMO previewHash → autorizada; imp/ICMS, IBSCBS e vTotDFe saem do cálculo; snapshot confere', async () => {
    const repository = repositoryWithGo();
    const service = previewService(repository);
    const harness = transportHarness(simulator, { taxes: createTransportTaxPort(service) });
    const { service: prestacao, payload } = await payloadOf(harness, cargaInput());
    const preview = await service.preview(OWNER, payload);
    const result = await harness.issuance.issue(harness.fiscalCtx(), {
      origin: { kind: 'prestacao_transporte', id: prestacao.id }, type: 'cte', establishmentId: EST_A, previewHash: preview.previewHash, idempotencyKey: key('nota'),
    });
    expect(result.document.status).toBe('autorizada');
    const post = simulator.requests.filter((request) => request.method === 'POST' && request.path.endsWith('/documentos')).at(-1);
    const body = post?.body as Tree;
    // R27-B0: o corpo é o do contrato publicado; os valores são os da prévia (centavos → texto decimal, exato).
    const icms = Object.values(preview.result.icms.xml as Record<string, Record<string, unknown>>)[0]!;
    const reais = (cents: unknown) => (Number(cents) / 100).toFixed(2);
    expect(body).toMatchObject({ icms: { base: reais(icms.vBC_cents), valor: reais(icms.vICMS_cents) }, valor_total_dfe: '1200.00' });
    const reforma = preview.result.ibsCbs.parts[0]!.xml as { CST: string; cClassTrib: string; gIBSCBS: { vBC_cents: number; vIBS_cents: number; gCBS: { vCBS_cents: number } } };
    expect(body).toMatchObject({ ibscbs: { cst: reforma.CST, valores: { base: reais(reforma.gIBSCBS.vBC_cents), cbs: { valor: reais(reforma.gIBSCBS.gCBS.vCBS_cents) } } } });
    const snapshot = buildTaxCalculationSnapshot((await createTransportTaxPort(service).calculate(null, {
      scope: OWNER, actorId: 'financeiro-1', origin: { kind: 'prestacao_transporte', id: prestacao.id, ownerUserId: 'x', factDate: '2026-12-10', recipientPartyId: null,
        referencedDocumentId: null, payload: payload as unknown as Record<string, unknown> }, payload, type: 'cte', establishmentId: EST_A, knownAt: NOW,
    })).calculation);
    expect(snapshot.id).toBe(result.document.calculationId);
  });

  it('previewHash antigo (a prestação mudou depois da prévia) → 409 FISCAL_PREVIEW_STALE, nada enviado', async () => {
    const service = previewService(repositoryWithGo());
    const harness = transportHarness(simulator, { taxes: createTransportTaxPort(service) });
    const { service: prestacao, payload } = await payloadOf(harness, cargaInput());
    const preview = await service.preview(OWNER, payload);
    await harness.services.update(harness.transportCtx, prestacao.id, { serviceValueCents: 130_000, receivableCents: 130_000,
      components: [{ name: 'FRETE PESO', valueCents: 110_000 }, { name: 'PEDAGIO', valueCents: 20_000 }], expectedRowVersion: prestacao.rowVersion }, key('alteracao'));
    const before = simulator.requests.length;
    const error = await harness.issuance.issue(harness.fiscalCtx(), {
      origin: { kind: 'prestacao_transporte', id: prestacao.id }, type: 'cte', establishmentId: EST_A, previewHash: preview.previewHash, idempotencyKey: key('nota'),
    }).then(() => null, (caught: unknown) => caught as { code?: string });
    expect(error?.code).toBe('FISCAL_PREVIEW_STALE');
    expect(simulator.requests.length).toBe(before);
  });

  it('CT-e OS e CT-e Simplificado: grupos pelo cálculo (IBSCBS por entrega no simplificado) e autorizados', async () => {
    const service = previewService(repositoryWithGo());
    const harness = transportHarness(simulator, { taxes: createTransportTaxPort(service) });
    for (const [input, type] of [[osInput({ osService: 'transporte_valores' }), 'cteos'], [simplificadoInput(), 'cte_simplificado']] as const) {
      const { service: prestacao, payload } = await payloadOf(harness, input);
      const preview = await service.preview(OWNER, payload);
      const result = await harness.issuance.issue(harness.fiscalCtx(), {
        origin: { kind: 'prestacao_transporte', id: prestacao.id }, type, establishmentId: EST_A, previewHash: preview.previewHash, idempotencyKey: key(type),
      });
      expect(result.document.status, type).toBe('autorizada');
      const body = simulator.requests.filter((request) => request.method === 'POST' && request.path.endsWith('/documentos')).at(-1)?.body as Tree;
      const corpo = body as unknown as { icms: { valor?: string }; ibscbs?: Reforma; entregas?: Array<{ ibscbs: Reforma }> };
      const icms = Object.values(preview.result.icms.xml as Record<string, Record<string, unknown>>)[0]!;
      expect(corpo.icms.valor).toBe((Number(icms.vICMS_cents) / 100).toFixed(2));
      const cbs = preview.result.ibsCbs.parts.map((part) => ((part.xml as { gIBSCBS: { gCBS: { vCBS_cents: number } } }).gIBSCBS.gCBS.vCBS_cents / 100).toFixed(2));
      // No Simplificado o emissor soma o IBS/CBS das entregas (NT CT-e 2026.004 §8): vão os da prévia, entrega a entrega.
      const recebidas = type === 'cte_simplificado' ? corpo.entregas!.map((entrega) => entrega.ibscbs) : [corpo.ibscbs!];
      expect(recebidas.map((grupo) => grupo.valores.cbs.valor)).toEqual(cbs);
    }
  });
});
