import { beforeEach, describe, expect, it } from 'vitest';

import { buildNfgasDocument } from '../api/src/fiscal/gas/index.js';
import { OPEN_NOTAS_V2_MODELS } from '../api/src/fiscal/providers/open-notas/v2/models/index.js';
import { BARCODE, gasHarness } from './helpers/utility-fixtures.js';

/*
 * F4-M6 (REQ-F4-113): NFGas (76) do ciclo do contrato e da leitura do medidor — enriquecedor (unidade, leitura da
 * competência, cobrança), cálculo com fonte e o corpo do open_notas_br (MOC NFGas 1.00g Anexo I). Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-SINTETICO-m6b', companyId: 'company-SINTETICO-m6b-A' };
let h: Awaited<ReturnType<typeof gasHarness>>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- corpo do provedor: forma livre

beforeEach(async () => {
  h = await gasHarness(SCOPE);
});

async function failure(promise: Promise<unknown>): Promise<Error & { code?: string; statusCode?: number }> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('era para falhar');
}

function seed(contractId: string, saleId: string, reading: { previous: string; current: string; readOn?: string } = { previous: '1200.0000', current: '1250.5000' },
  meter: { equipmentType: '1' | '2'; meterType: '1' | '2' | '3' | '4' | null } = { equipmentType: '1', meterType: '3' }) {
  const unit = h.repository.seedUnit(SCOPE, {
    contractId, productId: h.gas.id, unitCode: 'INST-0001', installationType: '1', consumptionClass: '03', classDescription: null,
    serviceAddressCityIbge: '3550308', cClass: '0100101', meter: { ...meter, serial: 'MED-SINT-1' },
  });
  h.repository.seedReading(SCOPE, { unitId: unit.id, previousReadOn: '2026-10-30', previousDec: reading.previous, readOn: reading.readOn ?? '2026-11-28',
    currentDec: reading.current, correctionFactorDec: null, nextReadOn: '2026-12-29' });
  h.repository.seedBillingCode(SCOPE, saleId, BARCODE);
  return unit;
}

describe('F4-M6: NFGas do ciclo e da leitura', () => {
  it('NFGas do ciclo com a leitura do mês: gMed, quantidade = consumo, gFat com a próxima leitura', async () => {
    const cycle = await h.cycle('2026-11', '50.5');
    seed(cycle.contract.id, cycle.sale.id);
    const composition = await h.compose(cycle.origin);
    const doc = (composition.document as Json).documento as Json;
    expect(doc.ide).toMatchObject({ mod: '76', cMunFG: '3550308', finNFGas: '0', tpFat: '1' });
    expect(doc.instalacao).toMatchObject({ idInstalacao: 'INST-0001', tpInstalacao: '1', tpClasse: '03', nContrato: String(cycle.contract.number) });
    expect(doc.gMed).toEqual([{ nMed: '01', idEqp: 'MED-SINT-1', dMedAnt: '2026-10-30', vMedAnt_dec: '1200.0000', dMedAtu: '2026-11-28',
      vMedAtu_dec: '1250.5000', tpEqp: '1', tpMedidor: '3' }]);
    expect(doc.det[0].prod).toMatchObject({ indOrigemQtd: '2', gMedicao: { nMed: '01', gMedida: { uMed: '1', vMed_dec: '50.5000' } }, cClass: '0100101', CFOP: '5652',
      uMed: '1', qFaturada_dec: '50.5000', vItem_cents: 520, vProd_cents: 26260 });
    expect(doc.det[0].imposto.orig).toBe('0');
    expect(doc.gFat).toMatchObject({ CompetFat: '202611', dVencFat: '2026-11-20', dProxLeitura: '2026-12-29', codBarras: BARCODE });
    expect(composition.totals.documentCents).toBe(26260);
    expect(() => OPEN_NOTAS_V2_MODELS.nfgas.build(composition.document)).not.toThrow();
    expect(() => OPEN_NOTAS_V2_MODELS.nfgas.assertTotals(composition.document)).not.toThrow();
  });

  it('equipamento medidor exige tpMedidor (regra 520)', () => {
    expect(() => buildNfgasDocument({ ...minimalInput(), meter: { equipmentType: '1', meterType: null, serial: 'MED-SINT-1' } }))
      .toThrow(expect.objectContaining({ code: 'GAS_INVALID' }));
    expect(() => buildNfgasDocument({ ...minimalInput(), meter: { equipmentType: '2', meterType: '1', serial: 'CONV-SINT-1' } }))
      .toThrow(expect.objectContaining({ code: 'GAS_INVALID' }));
  });

  it('quantidade faturada diferente do consumo medido → 422 NFGAS_QUANTITY_MISMATCH', async () => {
    const cycle = await h.cycle('2026-11', '49');
    seed(cycle.contract.id, cycle.sale.id);
    expect(await failure(h.compose(cycle.origin))).toMatchObject({ code: 'NFGAS_QUANTITY_MISMATCH', statusCode: 422 });
  });

  it('sem leitura na competência → 422 NFGAS_READING_MISSING; sem linha digitável → 422 NFGAS_BILLING_CODE_MISSING', async () => {
    const cycle = await h.cycle('2026-11', '50.5');
    seed(cycle.contract.id, cycle.sale.id, { previous: '1200.0000', current: '1250.5000', readOn: '2026-12-28' });
    expect(await failure(h.compose(cycle.origin))).toMatchObject({ code: 'NFGAS_READING_MISSING', statusCode: 422 });
    const other = await h.cycle('2026-10', '50.5');
    const unit = h.repository.seedUnit(SCOPE, { contractId: other.contract.id, productId: h.gas.id, unitCode: 'INST-0002', installationType: '1', consumptionClass: '03',
      classDescription: null, serviceAddressCityIbge: '3550308', cClass: '0100101', meter: { equipmentType: '1', meterType: '3', serial: 'MED-SINT-2' } });
    h.repository.seedReading(SCOPE, { unitId: unit.id, previousReadOn: '2026-09-30', previousDec: '10.0000', readOn: '2026-10-28', currentDec: '60.5000',
      correctionFactorDec: null, nextReadOn: '2026-11-28' });
    expect(await failure(h.compose(other.origin))).toMatchObject({ code: 'NFGAS_BILLING_CODE_MISSING', statusCode: 422 });
  });
});

function minimalInput(): Parameters<typeof buildNfgasDocument>[0] {
  const address = { logradouro: 'Rua SINTETICO', numero: '1', complemento: null, bairro: 'Centro', municipioIbge: '3550308', uf: 'SP', cep: '01001000', pais: 'BR' };
  return {
    calculationId: '9e8d7c6b-5a49-4382-a1b0-c9d8e7f6a5b4', dhEmi: '2026-12-10T12:00:00-03:00',
    emitter: { cnpj: '12345678000195', ie: '110042490114', name: 'Distribuidora SINTETICA', address },
    recipient: { document: { tipo: 'cnpj', valor: '11222333000181' }, name: 'Cliente SINTETICO', ie: null, address },
    cMunFG: '3550308', contractNumber: '41',
    unit: { unitCode: 'INST-0001', installationType: '1', consumptionClass: '03', classDescription: null, cClass: '0100101' },
    meter: { equipmentType: '1', meterType: '3', serial: 'MED-SINT-1' },
    reading: { previousReadOn: '2026-10-30', previousDec: '1200.0000', readOn: '2026-11-28', currentDec: '1250.5000', consumptionDec: '50.5000',
      correctionFactorDec: null, nextReadOn: '2026-12-29' },
    billing: { competence: '2026-11', dueDate: '2026-11-20', barcode: BARCODE },
    item: { itemId: 'gas-1', code: 'GASNAT', description: 'Gás SINTETICO', origin: 0, quantityDec: '50.5000', unitCents: 520, discountCents: 0 },
    taxes: { ok: true, items: [], cfop: '5652', rules: [], warnings: [], engineVersion: 'fiscal-engine:v1', roundingRule: 'nbr5891-half-even-v1' },
  } as unknown as Parameters<typeof buildNfgasDocument>[0];
}