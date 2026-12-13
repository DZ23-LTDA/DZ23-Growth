import { beforeEach, describe, expect, it } from 'vitest';

import { taxOf } from '../shared/src/fiscal-math.js';
import { OPEN_NOTAS_V2_MODELS } from '../api/src/fiscal/providers/open-notas/v2/models/index.js';
import { telecomHarness } from './helpers/utility-fixtures.js';

/*
 * F4-M5 (REQ-F4-112): NFCom (62) do ciclo do contrato — enriquecedor (assinante, perfis, cobrança), cálculo com fonte
 * (ICMS da regra SINTETICA da empresa, PIS/COFINS e IBS/CBS do catálogo) e o corpo do open_notas_br (MOC NFCom 1.00a
 * Anexo I). Dados SINTETICOS; cClass da tabela oficial (Informe Técnico NFCom 2025.001 v1.01).
 */
const SCOPE = { tenantId: 'tenant-SINTETICO-m5', companyId: 'company-SINTETICO-m5-A' };
let h: Awaited<ReturnType<typeof telecomHarness>>;

beforeEach(async () => {
  h = await telecomHarness(SCOPE);
});

async function failure(promise: Promise<unknown>): Promise<Error & { code?: string; statusCode?: number; details?: Record<string, unknown> }> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('era para falhar');
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- corpo do provedor: forma livre, conferida campo a campo

describe('F4-M5: NFCom do ciclo do contrato', () => {
  it('ciclo de contrato de internet gera NFCom com cClass da tabela oficial e período de faturamento', async () => {
    const cycle = await h.cycle('2026-11', [{ itemId: h.internet.id, quantity: '1', unitPriceCents: 9990 }]);
    h.setup(cycle);
    const composition = await h.compose(cycle.origin);
    const doc = (composition.document as Json).documento as Json;
    expect(doc.ide).toMatchObject({ mod: '62', cMunFG: '3550308', finNFCom: '0', tpFat: '0' });
    expect(doc.ide.indPrePago).toBeUndefined();
    expect(doc.assinante).toMatchObject({ iCodAssinante: 'ASS-001', tpAssinante: '3', tpServUtil: '4', nContrato: String(cycle.contract.number), dContratoIni: '2026-01-01' });
    expect(doc.det).toHaveLength(1);
    expect(doc.det[0].prod).toMatchObject({ cClass: '0801201', CFOP: '5307', uMed: '4', qFaturada_dec: '1.0000', vItem_cents: 9990, vProd_cents: 9990 });
    expect(doc.gFat).toMatchObject({ CompetFat: '202611', dVencFat: '2026-11-20', dPerUsoIni: '2026-11-01', dPerUsoFim: '2026-11-30' });
    expect(doc.gFat.codBarras).toMatch(/^\d{44}$/u);
    // ICMS interno de SP da regra SINTETICA da empresa (180000 ppm) sobre o valor do item.
    expect(doc.det[0].imposto.ICMS00).toEqual({ CST: '00', vBC_cents: 9990, pICMS_ppm: 180000, vICMS_cents: taxOf(9990, 180000) });
    expect(doc.total.vNF_cents).toBe(9990);
    expect(composition.totals.documentCents).toBe(9990);
    expect(composition.previewHash).toMatch(/^[0-9a-f]{64}$/u);
    // O corpo passa pelas conferências do contrato v2 (unidades, totais e base × alíquota).
    expect(() => OPEN_NOTAS_V2_MODELS.nfcom.build(composition.document)).not.toThrow();
    expect(() => OPEN_NOTAS_V2_MODELS.nfcom.assertTotals(composition.document)).not.toThrow();
  });

  it('cClass fora da tabela vigente na data do fato → 422 com o código', async () => {
    const cycle = await h.cycle('2026-11', [{ itemId: h.internet.id, quantity: '1', unitPriceCents: 9990 }]);
    h.setup(cycle, { cClass: '0100101' });
    const error = await failure(h.compose(cycle.origin));
    expect(error).toMatchObject({ code: 'TAX_CALCULATION_GAPS', statusCode: 422 });
    const gaps = (error.details as { gaps: Array<{ code: string; message: string }> }).gaps;
    expect(gaps.find((gap) => gap.code === 'FISCAL_CODE_NOT_FOUND')?.message).toContain('0100101');
  });

  it('item pré-pago marca o indicador exigido pela regra G87', async () => {
    const cycle = await h.cycle('2026-11', [{ itemId: h.internet.id, quantity: '1', unitPriceCents: 9990 }]);
    h.setup(cycle, { prepaid: true });
    const doc = ((await h.compose(cycle.origin)).document as Json).documento as Json;
    expect(doc.ide.indPrePago).toBe('1');
  });

  it('pré-pago misturado com pós-pago na mesma nota → 422 NFCOM_PREPAID_MIXED', async () => {
    const cycle = await h.cycle('2026-11', [{ itemId: h.internet.id, quantity: '1', unitPriceCents: 9990 }, { itemId: h.roteador.id, quantity: '1', unitPriceCents: 1500 }]);
    h.setup(cycle);
    const profile = h.repository.profiles.find((row) => row.productId === h.internet.id)!;
    profile.prepaid = true;
    expect(await failure(h.compose(cycle.origin))).toMatchObject({ code: 'NFCOM_PREPAID_MIXED', statusCode: 422 });
  });

  it('total de PIS = soma dos itens (regra G116)', async () => {
    const cycle = await h.cycle('2026-11', [{ itemId: h.internet.id, quantity: '1', unitPriceCents: 9990 }, { itemId: h.roteador.id, quantity: '3', unitPriceCents: 1501 }]);
    h.setup(cycle);
    const composition = await h.compose(cycle.origin);
    const doc = (composition.document as Json).documento as Json;
    const pisItems = doc.det.map((det: Json) => det.imposto.PIS.vPIS_cents as number);
    expect(pisItems).toHaveLength(2);
    expect(doc.total.vPIS_cents).toBe(pisItems[0] + pisItems[1]);
    expect(doc.total.vCOFINS_cents).toBe(doc.det[0].imposto.COFINS.vCOFINS_cents + doc.det[1].imposto.COFINS.vCOFINS_cents);
    expect(doc.total.vProd_cents).toBe(9990 + 4503);
    expect(doc.total.ICMSTot.vICMS_cents).toBe(doc.det[0].imposto.ICMS00.vICMS_cents + doc.det[1].imposto.ICMS00.vICMS_cents);
    // Total adulterado → o contrato recusa antes de enviar (TOTAL_DIVERGENTE).
    const tampered = structuredClone(composition.document) as Json;
    tampered.documento.total.vPIS_cents += 1;
    expect(() => OPEN_NOTAS_V2_MODELS.nfcom.assertTotals(tampered)).toThrow(expect.objectContaining({ providerCode: 'TOTAL_DIVERGENTE' }));
  });

  it('contrato sem assinante cadastrado → 422 NFCOM_SUBSCRIBER_MISSING; serviço sem perfil → 422 NFCOM_PRODUCT_PROFILE_MISSING', async () => {
    const semAssinante = await h.cycle('2026-11', [{ itemId: h.internet.id, quantity: '1', unitPriceCents: 9990 }]);
    expect(await failure(h.compose(semAssinante.origin))).toMatchObject({ code: 'NFCOM_SUBSCRIBER_MISSING', statusCode: 422 });
    const semPerfil = await h.cycle('2026-12', [{ itemId: h.internet.id, quantity: '1', unitPriceCents: 9990 }]);
    h.setup(semPerfil, { noProfileFor: h.internet.id });
    expect(await failure(h.compose(semPerfil.origin))).toMatchObject({ code: 'NFCOM_PRODUCT_PROFILE_MISSING', statusCode: 422 });
  });

  it('ciclo de NFS-e (sem assinante) não ganha dados da NFCom no snapshot', async () => {
    const cycle = await h.cycle('2026-11', [{ itemId: h.internet.id, quantity: '1', unitPriceCents: 9990 }]);
    const snapshot = await h.read(cycle.origin);
    expect(snapshot.payload).not.toHaveProperty('enrichments');
  });
});
