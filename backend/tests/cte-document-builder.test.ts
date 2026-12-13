import { describe, expect, it } from 'vitest';

import { OPEN_NOTAS_V2_MODELS } from '../api/src/fiscal/providers/open-notas/v2/models/index.js';
import { toOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/envelope.mapper.js';
import { dhEmiFor } from '../api/src/fiscal/dh-emi.js';
import { FiscalIssuanceError } from '../api/src/fiscal/issuance/index.js';
import { taxCalculationId, taxInputSha256 } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import {
  TRANSPORT_TAX_NOT_AVAILABLE_MESSAGE,
  TransportServiceError,
  TransportServiceService,
  allocateReceivable,
  buildCteDocument,
  createCteDocumentComposer,
  createCteOriginReader,
  routeComposerByModel,
} from '../api/src/fiscal/transport/index.js';
import {
  CNPJ_EMITENTE,
  COMPANY_A,
  EST_A,
  NFE_1,
  NFE_2,
  NFE_3,
  TENANT,
  actor,
  cargaInput,
  osInput,
  simplificadoInput,
  syntheticTransportTax,
  transportBackend,
  transportSeed,
  type Tree,
} from './helpers/transport-fixtures.js';

import type { FiscalDocumentComposer, FiscalDocumentType, FiscalOriginSnapshot } from '../api/src/fiscal/issuance/index.js';
import type { CteOriginPayload, CteTaxCalculation, TransportDocumentType, TransportServiceInput } from '../api/src/fiscal/transport/index.js';

/*
 * F4-M1: montagem do CT-e (57), CT-e OS (67) e CT-e Simplificado (57, tpCTe 5) pelos grupos do MOC CT-e 4.00 Anexo I e
 * do PL CT-e 4.00 (NT 2026.004 RTC), com o imposto SÓ do cálculo (porta da M2) e o compositor da D4. Dados SINTETICOS.
 */
const scope = { tenantId: TENANT, companyId: COMPANY_A };
const knownAt = new Date('2026-12-10T15:00:00.000Z');
let seq = 0;

async function originOf(input: TransportServiceInput, seed = transportSeed()): Promise<FiscalOriginSnapshot> {
  const backend = transportBackend(seed);
  const svc = new TransportServiceService({ backend, clock: { now: () => knownAt } });
  const { service } = await svc.create(actor(), { ...input, idempotencyKey: `chave-m1-builder-${++seq}-SINTETICO` });
  return createCteOriginReader(backend.repository).read(undefined, scope, { kind: 'prestacao_transporte', id: service.id }, { actorId: 'financeiro-1' });
}

async function calcFor(origin: FiscalOriginSnapshot, type: FiscalDocumentType): Promise<CteTaxCalculation> {
  const result = await syntheticTransportTax().calculate(undefined, {
    scope, actorId: 'financeiro-1', origin, payload: origin.payload as unknown as CteOriginPayload, type: type as TransportDocumentType, establishmentId: EST_A, knownAt,
  });
  return { ...result, calculationId: '3f2a9c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b', dhEmi: '2026-12-10T12:00:00-03:00' };
}

const doc = (built: Readonly<Record<string, unknown>>) => built.documento as Tree;

describe('F4-M1: buildCteDocument', () => {
  it('buildCteDocument: vTPrest = soma dos componentes e vRec informado em centavos', async () => {
    const origin = await originOf(cargaInput({ receivableCents: 110_000 }));
    const built = buildCteDocument(origin, await calcFor(origin, 'cte'));
    const documento = doc(built);
    expect(documento.vPrest).toEqual({ vTPrest_cents: 120_000, vRec_cents: 110_000,
      Comp: [{ xNome: 'FRETE PESO', vComp_cents: 100_000 }, { xNome: 'PEDAGIO', vComp_cents: 20_000 }] });
    expect(documento.vPrest.Comp.reduce((sum: number, item: Tree) => sum + Number(item.vComp_cents), 0)).toBe(documento.vPrest.vTPrest_cents);
    expect(JSON.stringify(built)).not.toMatch(/"[vp][A-Z][A-Za-z]*":-?\d/u); // dinheiro e alíquota só com _cents/_ppm
    // Os componentes adulterados depois de lidos não passam.
    const tampered = structuredClone(origin) as unknown as { payload: { service: { components: Array<{ valueCents: number }> } } };
    tampered.payload.service.components[0]!.valueCents = 1;
    expect(() => buildCteDocument(tampered as unknown as FiscalOriginSnapshot, {} as CteTaxCalculation)).toThrow(TransportServiceError);
  });

  it('buildCteDocument: imp vem do cálculo (M2), nunca de campo da prestação', async () => {
    const origin = await originOf(cargaInput());
    // Mesmo que alguém pendure "alíquota" na prestação, o builder não lê: só o cálculo define o imp.
    const poisoned = structuredClone(origin) as unknown as { payload: { service: Record<string, unknown> } };
    poisoned.payload.service.icmsRatePpm = 999_999;
    poisoned.payload.service.imp = { ICMS: { ICMS00: { CST: '00', vBC_cents: 1, pICMS_ppm: 999_999, vICMS_cents: 1 } } };
    const calc = await calcFor(origin, 'cte');
    const built = buildCteDocument(poisoned as unknown as FiscalOriginSnapshot, calc);
    expect(doc(built).imp.ICMS).toEqual(calc.icms);
    expect(doc(built).imp.IBSCBS).toEqual(calc.ibsCbs);
    expect(JSON.stringify(built)).not.toContain('999999');
    // Sem grupo de ICMS válido no cálculo: recusa (nunca imposto inventado).
    expect(() => buildCteDocument(origin, { ...calc, icms: {} })).toThrow(TransportServiceError);
  });

  it('CT-e 57: grupos do leiaute (ide, toma3, rem, dest, infCTeNorm com infCarga, infDoc e modal rodoviário)', async () => {
    const origin = await originOf(cargaInput());
    const built = buildCteDocument(origin, await calcFor(origin, 'cte'));
    const documento = doc(built);
    expect(built.calculo).toEqual({ id: '3f2a9c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b' });
    expect(built.emitente).toMatchObject({ CNPJ: CNPJ_EMITENTE, CRT: '3', enderEmit: { cMun: '5208707', UF: 'GO' } });
    expect(documento.ide).toMatchObject({ mod: '57', tpCTe: '0', tpServ: '0', modal: '01', CFOP: '5353', cUF: '52', UFIni: 'GO', UFFim: 'GO',
      cMunIni: '5208707', cMunFim: '5201405', indIEToma: '1', toma3: { toma: '0' } });
    expect(documento.rem).toMatchObject({ CNPJ: '11444777000161', xNome: 'Remetente SINTETICO', enderReme: { cMun: '5208707', UF: 'GO' } });
    expect(documento.dest).toMatchObject({ xNome: 'Destinatario 2 SINTETICO', enderDest: { cMun: '5201405' } });
    expect(documento.infCTeNorm.infDoc).toEqual({ infNFe: [{ chave: NFE_1 }, { chave: NFE_2 }] });
    expect(documento.infCTeNorm.infCarga).toEqual({ vCarga_cents: 500_000, proPred: 'Produtos SINTETICOS',
      infQ: [{ cUnid: '01', tpMed: 'PESO BRUTO', qCarga_dec: '1250.5000' }] });
    expect(documento.infCTeNorm.infModal).toEqual({ versaoModal: '4.00', rodo: {} }); // RNTRC: cofre do emissor (ONB-073)
    expect(documento.ide.nCT).toBeUndefined(); // numeração é do emissor (ONB-023)
    // Passa pelas conferências do adaptador v2 (unidades, obrigatórios, base × alíquota).
    expect(() => toOpenNotasV2(built, 'cte', { reference: 'M1SINTETICO'.padEnd(31, '0') + '1', replaces: null, environment: 'simulacao' })).not.toThrow();
  });

  it('tomador "outro" vai no toma4 com os dados completos', async () => {
    const origin = await originOf(cargaInput({ taker: 'outro', parties: [...cargaInput().parties, { partyId: '1a000000-0000-4000-8000-000000000004', role: 'tomador_outro' }] }));
    const documento = doc(buildCteDocument(origin, await calcFor(origin, 'cte')));
    expect(documento.ide.toma3).toBeUndefined();
    expect(documento.ide.toma4).toMatchObject({ toma: '4', CNPJ: '11444777000161', xNome: 'Tomador SINTETICO', enderToma: { UF: 'GO' } });
  });

  it('cte_simplificado leva tpCTe do simplificado e uma entrega por destinatário', async () => {
    const origin = await originOf(simplificadoInput({ receivableCents: 90_000 }));
    const calc = await calcFor(origin, 'cte_simplificado');
    const built = buildCteDocument(origin, calc);
    const documento = doc(built);
    expect(documento.ide).toMatchObject({ mod: '57', tpCTe: '5', UFIni: 'GO', UFFim: 'DF' });
    expect(documento.toma).toMatchObject({ toma: '0', indIEToma: '1', xNome: 'Remetente SINTETICO' });
    expect(documento.det).toHaveLength(2);
    expect(documento.det[0]).toMatchObject({ cMunFim: '5300108', vPrest_cents: 60_000, infNFe: [{ chNFe: NFE_1 }] });
    expect(documento.det[1]).toMatchObject({ cMunFim: '5201405', vPrest_cents: 30_001, infNFe: [{ chNFe: NFE_2 }, { chNFe: NFE_3 }] });
    expect(documento.det.map((item: { IBSCBS: unknown }) => item.IBSCBS)).toEqual(calc.deliveriesIbsCbs);
    // Totais = soma exata das entregas (o valor a receber é repartido sem perder centavo).
    expect(documento.total.vTPrest_cents).toBe(90_001);
    expect(documento.total.vTRec_cents).toBe(90_000);
    expect(documento.det.reduce((sum: number, item: Tree) => sum + Number(item.vRec_cents), 0)).toBe(90_000);
    expect(documento.vPrest).toBeUndefined();
    expect(documento.imp.IBSCBS).toBeUndefined();
    expect(() => toOpenNotasV2(built, 'cte_simplificado', { reference: 'M1SINTETICO'.padEnd(31, '0') + '2', replaces: null, environment: 'simulacao' })).not.toThrow();
  });

  it('cteos não aceita infCarga', async () => {
    const origin = await originOf(osInput());
    const calc = await calcFor(origin, 'cteos');
    const built = buildCteDocument(origin, calc);
    const documento = doc(built);
    expect(documento.ide).toMatchObject({ mod: '67', tpServ: '6', indIEToma: '1' });
    expect(documento.toma).toMatchObject({ CNPJ: '11444777000161', xNome: 'Tomador SINTETICO' });
    expect(documento.infCTeNorm).toEqual({ infServico: { xDescServ: 'Fretamento SINTETICO' }, infModal: { versaoModal: '4.00', rodoOS: {} } });
    expect(documento.infCarga).toBeUndefined();
    expect(documento.infCTeNorm.infCarga).toBeUndefined();
    // Prestação adulterada com carga: o builder recusa; e o modelo do adaptador recusa infCarga no CT-e OS.
    const tampered = structuredClone(origin) as unknown as { payload: { service: Record<string, unknown> } };
    tampered.payload.service.cargo = cargaInput().cargo;
    expect(() => buildCteDocument(tampered as unknown as FiscalOriginSnapshot, calc)).toThrow(/carga|infCarga/iu);
    const withCargo = structuredClone(built) as { documento: { infCTeNorm: Record<string, unknown> } };
    withCargo.documento.infCTeNorm.infCarga = { vCarga_cents: 1, proPred: 'x', infQ: [] };
    expect(() => OPEN_NOTAS_V2_MODELS.cteos.build(withCargo)).toThrow(/não tem carga/u);
  });

  it('ator sem CPF/CNPJ ou sem endereço → 422 com o que falta, nada é montado', async () => {
    const seed = transportSeed();
    seed.parties![Object.keys(seed.parties!)[0]!]!.address = null;
    const origin = await originOf(cargaInput(), seed);
    const error = (() => { try { buildCteDocument(origin, {} as CteTaxCalculation); return null; } catch (failure) { return failure as TransportServiceError; } })();
    expect(error?.code).toBe('FISCAL_TRANSPORT_INVALID');
    expect(JSON.stringify(error?.details)).toContain('endereço completo');
  });

  it('valor a receber repartido pelas entregas sem perder centavo (maior resto)', () => {
    expect(allocateReceivable(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(allocateReceivable(90_000, [60_000, 30_001])).toEqual([59_999, 30_001]);
    expect(allocateReceivable(0, [5, 5])).toEqual([0, 0]);
  });

  it('dhEmi no fuso do estabelecimento, com o deslocamento', () => {
    expect(dhEmiFor(new Date('2026-12-10T15:00:00.000Z'), 'America/Sao_Paulo')).toBe('2026-12-10T12:00:00-03:00');
    expect(dhEmiFor(new Date('2026-12-10T15:00:00.900Z'), 'America/Manaus')).toBe('2026-12-10T11:00:00-04:00');
  });
});

describe('F4-M1: compositor do CT-e (porta da D4)', () => {
  const composeInput = (origin: FiscalOriginSnapshot, type: FiscalDocumentType) => ({
    scope, actorId: 'financeiro-1', origin, type, purpose: 'normal' as const, establishmentId: EST_A, knownAt,
  });

  it('sem a M2: recusa clara "cálculo do transporte ainda não disponível" e nada é montado', async () => {
    const origin = await originOf(cargaInput());
    const error = await createCteDocumentComposer().compose(undefined, composeInput(origin, 'cte')).then(() => null, (failure: FiscalIssuanceError) => failure);
    expect(error).toBeInstanceOf(FiscalIssuanceError);
    expect(error?.code).toBe('FISCAL_ENGINE_NOT_READY');
    expect(error?.message).toBe(TRANSPORT_TAX_NOT_AVAILABLE_MESSAGE);
    expect(error?.message).toContain('Cálculo do transporte ainda não disponível');
  });

  it('com o cálculo: id do cálculo = id do snapshot da C1, dhEmi do fuso, previewHash e totais do cálculo', async () => {
    const origin = await originOf(cargaInput());
    const composition = await createCteDocumentComposer({ taxes: syntheticTransportTax() }).compose(undefined, composeInput(origin, 'cte'));
    expect((composition.document as { calculo: { id: string } }).calculo.id)
      .toBe(taxCalculationId(COMPANY_A, taxInputSha256(composition.calculation.input), knownAt));
    expect(composition.document.dhEmi).toBe('2026-12-10T12:00:00-03:00');
    expect(composition.previewHash).toBe('ab'.repeat(32));
    expect(composition.cityIbge).toBe('5208707');
    expect(composition.totals.documentCents).toBe(120_000);
  });

  it('modelo diferente do da prestação → 409 FISCAL_TRANSPORT_MODEL_MISMATCH; RNTRC não configurado → 409', async () => {
    const origin = await originOf(cargaInput());
    const composer = createCteDocumentComposer({ taxes: syntheticTransportTax() });
    const mismatch = await composer.compose(undefined, composeInput(origin, 'cteos')).then(() => null, (failure: TransportServiceError) => failure);
    expect(mismatch?.code).toBe('FISCAL_TRANSPORT_MODEL_MISMATCH');
    const noRntrc = await originOf(cargaInput(), transportSeed({ carrier: {} }));
    const refused = await composer.compose(undefined, composeInput(noRntrc, 'cte')).then(() => null, (failure: TransportServiceError) => failure);
    expect(refused?.code).toBe('FISCAL_TRANSPORT_RNTRC_NOT_CONFIGURED');
  });

  it('roteia por modelo: CT-e para o transporte, o resto para o compositor das outras notas', async () => {
    const calls: string[] = [];
    const fake = (name: string): FiscalDocumentComposer => ({ async compose() { calls.push(name); throw new Error('parar'); } });
    const composer = routeComposerByModel(fake('transporte'), fake('outros'));
    for (const type of ['cte', 'cteos', 'cte_simplificado', 'nfe', 'nfse'] as const) {
      await composer.compose(undefined, composeInput({} as FiscalOriginSnapshot, type)).catch(() => undefined);
    }
    expect(calls).toEqual(['transporte', 'transporte', 'transporte', 'outros', 'outros']);
  });
});
