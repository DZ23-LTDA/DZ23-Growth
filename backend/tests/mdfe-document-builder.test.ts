import { describe, expect, it } from 'vitest';

import { OPEN_NOTAS_V2_MODELS } from '../api/src/fiscal/providers/open-notas/v2/models/index.js';
import { OpenNotasV2Error } from '../api/src/fiscal/providers/open-notas/index.js';
import {
  assertMdfeComposable,
  buildMdfeDocument,
  createMdfeOriginReader,
  mdfePreviewHash,
  mdfePreviewSummary,
  previewMdfeIssue,
} from '../api/src/fiscal/manifest/index.js';
import {
  APARECIDA,
  BRASILIA,
  COMPANY_A,
  CPF_1,
  CPF_3,
  CTE_1,
  CTE_2,
  EST_A,
  GOIANIA,
  NFE_1,
  NFE_2,
  PROPRIETARIO_CPF,
  TENANT,
  cargaPropriaInput,
  carregamentoPosteriorInput,
  fleetCtx,
  manifestCtx,
  manifestSeed,
  mdfeHarness,
  prestadorInput,
  seedFleet,
} from './helpers/manifest-fixtures.js';

import type { MdfeOriginPayload ,
  ManifestError} from '../api/src/fiscal/manifest/index.js';
import type { ManifestInput } from '../api/src/fiscal/manifest/index.js';

/*
 * F4-M3 (REQ-F4-109): corpo do MDF-e (modelo 58, rodoviário) montado no servidor a partir do manifesto — grupos do MOC
 * MDF-e 3.00b Anexo I / PL MDF-e 3.00b, SEM tributo — e as conferências antes de enviar (RNTRC do prestador, município
 * da tabela oficial, F18/F19, IE do emitente) e as do adaptador v2 (campos 1-1 e qCTe/qNFe, regra F51). SINTETICO.
 */
type Tree = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- leitura solta do corpo enviado
const scope = { tenantId: TENANT, companyId: COMPANY_A };

async function payloadFor(input: (ids: { tractor: string; driver: string; trailer: string }) => ManifestInput, options: { seed?: ReturnType<typeof manifestSeed> } = {}) {
  const harness = mdfeHarness(options.seed ? { seed: options.seed } : {});
  const fleet = await seedFleet(harness.manifests);
  const ids = { tractor: fleet.tractor.id, driver: fleet.driver1.id, trailer: fleet.trailer.id };
  const { manifest } = await harness.service.create(manifestCtx(), { ...input(ids), idempotencyKey: `manifesto-builder-${Math.random()}-SINTETICO` });
  const origin = await createMdfeOriginReader(harness.manifests).read(undefined, scope, { kind: 'manifesto', id: manifest.id }, { actorId: 'x' });
  return { harness, fleet, ids, manifest, payload: origin.payload as unknown as MdfeOriginPayload, origin };
}

const build = (payload: MdfeOriginPayload) => buildMdfeDocument(payload, { calculationId: '3f2a9c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b', dhEmi: '2026-12-10T12:00:00-03:00' }) as Tree;

describe('buildMdfeDocument', () => {
  it('manifesto de carga própria com duas NF-e e um condutor gera o corpo do MDF-e', async () => {
    const { payload, fleet } = await payloadFor((ids) => cargaPropriaInput(ids));
    assertMdfeComposable(payload);
    const doc = build(payload);
    expect(doc.calculo).toEqual({ id: '3f2a9c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b' });
    expect(doc.emitente).toMatchObject({ CNPJ: '11222333000181', IE: '101234567', enderEmit: { cMun: GOIANIA, xMun: 'Goiania', UF: 'GO' } });
    const body = doc.documento;
    expect(body.ide).toEqual({ cUF: '52', tpEmit: '2', modal: '1', UFIni: 'GO', UFFim: 'DF', infMunCarrega: [{ cMunCarrega: GOIANIA, xMunCarrega: 'Goiania' }] });
    expect(body.infModal.versaoModal).toBe('3.00');
    expect(body.infModal.rodo.veicTracao).toEqual({
      placa: 'SIM1A23', RENAVAM: '12345678901', tara: 8_000, capKG: 20_000, condutor: [{ xNome: fleet.driver1.name, CPF: CPF_1 }], tpRod: '03', tpCar: '02', UF: 'GO',
    });
    expect(body.infDoc.infMunDescarga).toEqual([{ cMunDescarga: BRASILIA, xMunDescarga: 'Brasilia', infNFe: [{ chNFe: NFE_1 }, { chNFe: NFE_2 }] }]);
    expect(body.tot).toEqual({ qNFe: 2, vCarga_cents: 1_500_000, cUnid: '01', qCarga_dec: '12500.5000' });
    expect(body.prodPred).toEqual({ tpCarga: '05', xProd: 'Produtos SINTETICOS' });
    // Sem tributo e sem número/série (são do provedor e da autoridade).
    expect(JSON.stringify(body)).not.toMatch(/"(imp|ICMS|IBSCBS|vBC_cents|nMDF|serie|cMDF|cDV)"/u);
    // O adaptador v2 aceita o corpo (campos 1-1 e qNFe = documentos, regra F51).
    const model = OPEN_NOTAS_V2_MODELS.mdfe;
    expect(() => model.build(doc)).not.toThrow();
    expect(() => model.assertTotals(doc)).not.toThrow();
  });

  it('carregamento posterior: ide.indCarregaPosterior 1, descarregamento sem documentos e tot sem qCTe/qNFe (F21–F27)', async () => {
    const { payload } = await payloadFor((ids) => carregamentoPosteriorInput(ids));
    assertMdfeComposable(payload);
    const doc = build(payload);
    expect(doc.documento.ide).toMatchObject({ tpEmit: '2', UFIni: 'GO', UFFim: 'GO', indCarregaPosterior: '1' });
    expect(doc.documento.infDoc.infMunDescarga).toEqual([{ cMunDescarga: GOIANIA, xMunDescarga: 'Goiania' }]);
    expect(doc.documento.tot).toEqual({ vCarga_cents: 1_500_000, cUnid: '01', qCarga_dec: '12500.5000' });
    expect(() => OPEN_NOTAS_V2_MODELS.mdfe.build(doc)).not.toThrow();
    expect(() => OPEN_NOTAS_V2_MODELS.mdfe.assertTotals(doc)).not.toThrow();
    // Sem carregamento posterior o indicador não vai.
    const normal = build((await payloadFor((ids) => cargaPropriaInput(ids))).payload);
    expect(normal.documento.ide.indCarregaPosterior).toBeUndefined();
  });

  it('prestador: CT-e por município, reboque, seguro, contratante (infANTT) e tpTransp', async () => {
    const { payload } = await payloadFor((ids) => prestadorInput(ids));
    assertMdfeComposable(payload);
    const body = build(payload).documento;
    expect(body.ide).toMatchObject({ tpEmit: '1', tpTransp: '1', UFIni: 'GO', UFFim: 'GO' });
    expect(body.infDoc.infMunDescarga).toEqual([{ cMunDescarga: APARECIDA, xMunDescarga: 'Aparecida de Goiania', infCTe: [{ chCTe: CTE_1 }, { chCTe: CTE_2 }] }]);
    expect(body.tot).toMatchObject({ qCTe: 2, vCarga_cents: 900_000 });
    expect(body.tot.qNFe).toBeUndefined();
    expect(body.infModal.rodo.veicReboque).toEqual([{ placa: 'REB2B34', tara: 6_000, capKG: 30_000, tpCar: '02', UF: 'GO' }]);
    expect(body.infModal.rodo.infANTT).toEqual({ infContratante: [{ xNome: 'Contratante SINTETICO', CNPJ: '11444777000161' }] });
    expect(body.seg).toEqual([{ infResp: { respSeg: '1' }, infSeg: { xSeg: 'Seguradora SINTETICA', CNPJ: '11222333000181' }, nApol: 'AP-0001', nAver: ['AV-0001'] }]);
    expect(() => OPEN_NOTAS_V2_MODELS.mdfe.assertTotals(build(payload))).not.toThrow();
  });

  it('prestador sem RNTRC configurado no emissor → 409 MDFE_RNTRC_NOT_CONFIGURED (nada enviado)', async () => {
    const { payload } = await payloadFor((ids) => prestadorInput(ids), { seed: manifestSeed({ carrier: {} }) });
    const error = (() => { try { assertMdfeComposable(payload); return null; } catch (failure) { return failure as ManifestError; } })();
    expect(error?.code).toBe('MDFE_RNTRC_NOT_CONFIGURED');
    expect(error?.statusCode).toBe(409);
  });

  it('município fora da tabela oficial do IBGE → 422 MDFE_CITY_UNKNOWN com a fonte (F09/F12)', async () => {
    const { payload } = await payloadFor((ids) => cargaPropriaInput(ids), { seed: manifestSeed({ municipalities: { [GOIANIA]: 'Goiania' } }) });
    const error = (() => { try { assertMdfeComposable(payload); return null; } catch (failure) { return failure as ManifestError; } })();
    expect(error?.code).toBe('MDFE_CITY_UNKNOWN');
    expect(error?.details).toMatchObject({ cities: [BRASILIA] });
    expect(JSON.stringify(error?.details)).toContain('F12');
  });

  it('veículo de terceiro com proprietário CPF exige tipo de transportador TAC (F18) e leva o grupo prop', async () => {
    const harness = mdfeHarness();
    const fleet = await seedFleet(harness.manifests);
    const third = await fleet.vehicles.create(fleetCtx(), {
      idempotencyKey: 'tracao-terceiro-tac-SINTETICO', establishmentId: EST_A, kind: 'tracao', plate: 'TAC5E67', tareKg: 7_000, bodyType: '01', wheelType: '01',
      ownership: 'terceiro', ownerPartyId: PROPRIETARIO_CPF, ownerRntrc: '87654321', ownerType: 'tac_agregado', uf: 'GO',
    });
    const read = async (carrierType: ManifestInput['carrierType'], key: string) => {
      const { manifest } = await harness.service.create(manifestCtx(), {
        ...cargaPropriaInput({ tractor: third.vehicle.id, driver: fleet.driver1.id }, carrierType ? { carrierType, contractorPartyIds: [PROPRIETARIO_CPF] } : {}),
        idempotencyKey: key,
      });
      return (await createMdfeOriginReader(harness.manifests).read(undefined, scope, { kind: 'manifesto', id: manifest.id }, { actorId: 'x' })).payload as unknown as MdfeOriginPayload;
    };
    const withoutType = await read(null, 'manifesto-terceiro-sem-tipo-SINTETICO');
    const error = (() => { try { assertMdfeComposable(withoutType); return null; } catch (failure) { return failure as ManifestError; } })();
    expect(error?.code).toBe('MDFE_INVALID');
    expect(JSON.stringify(error?.details)).toContain('F18');
    const tac = await read('tac', 'manifesto-terceiro-tac-SINTETICO');
    assertMdfeComposable(tac);
    expect(build(tac).documento.infModal.rodo.veicTracao.prop).toEqual({ CPF: CPF_3, RNTRC: '87654321', xNome: 'Proprietario TAC SINTETICO', IE: 'ISENTO', UF: 'GO', tpProp: '0' });
  });

  it('o adaptador v2 recusa o corpo sem condutor ou com qNFe errado (antes de enviar)', async () => {
    const { payload } = await payloadFor((ids) => cargaPropriaInput(ids));
    const doc = build(payload);
    const noDriver = JSON.parse(JSON.stringify(doc)) as Tree;
    delete noDriver.documento.infModal.rodo.veicTracao.condutor;
    const missing = (() => { try { OPEN_NOTAS_V2_MODELS.mdfe.build(noDriver); return null; } catch (failure) { return failure as OpenNotasV2Error; } })();
    expect(missing).toBeInstanceOf(OpenNotasV2Error);
    expect(JSON.stringify(missing?.details)).toContain('infModal.rodo.veicTracao.condutor');
    const wrongCount = JSON.parse(JSON.stringify(doc)) as Tree;
    wrongCount.documento.tot.qNFe = 3;
    const count = (() => { try { OPEN_NOTAS_V2_MODELS.mdfe.assertTotals(wrongCount); return null; } catch (failure) { return failure as OpenNotasV2Error; } })();
    expect(count?.providerCode).toBe('TOTAL_DIVERGENTE');
    expect(JSON.stringify(count?.details)).toContain('F51');
  });

  it('prévia da emissão (rota): mesmo hash do compositor, resumo sem CPF e "só os seus"', async () => {
    const { harness, manifest, payload } = await payloadFor((ids) => cargaPropriaInput(ids));
    const preview = await previewMdfeIssue(harness.manifests, manifestCtx(), manifest.id);
    expect(preview).toMatchObject({ type: 'mdfe', origin: { kind: 'manifesto', id: manifest.id }, establishmentId: EST_A, previewHash: mdfePreviewHash(payload) });
    expect(JSON.stringify(preview)).not.toContain(CPF_1);
    const other = await previewMdfeIssue(harness.manifests, manifestCtx([], { actorId: 'vendedor-1', ownOnly: true }), manifest.id).then(() => null, (error: { code?: string }) => error);
    expect(other?.code).toBe('FISCAL_ORIGIN_NOT_FOUND');
  });
  it('previewHash muda quando o manifesto muda; o resumo da prévia não traz o CPF inteiro', async () => {
    const { payload } = await payloadFor((ids) => cargaPropriaInput(ids));
    const hash = mdfePreviewHash(payload);
    expect(hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(mdfePreviewHash({ ...payload, manifest: { ...payload.manifest, rowVersion: 2 } })).not.toBe(hash);
    const summary = JSON.stringify(mdfePreviewSummary(payload));
    expect(summary).not.toContain(CPF_1);
    expect(summary).toContain('***.982.247-**');
    expect(summary).toContain('sem tributo');
  });
});
