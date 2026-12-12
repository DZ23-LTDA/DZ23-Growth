import { describe, expect, it } from 'vitest';

import { GasReadingsService, GasUnitsService, InMemoryGasRepository, correctedVolumeDec, gasConsumptionDec } from '../api/src/fiscal/gas/index.js';

import type { GasActorContext } from '../api/src/fiscal/gas/index.js';

/*
 * F4-M6 (REQ-F4-113): leituras do medidor da unidade consumidora (grupo gMed da NFGas). Consumo em texto decimal de 4 casas,
 * sem float; leitura atual ≥ anterior; a leitura anterior é a atual da leitura de antes. Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-SINTETICO-m6', companyId: 'company-SINTETICO-m6-A' };
const OTHER = { tenantId: 'tenant-SINTETICO-m6', companyId: 'company-SINTETICO-m6-B' };
const CONTRACT = '0c5a0000-0000-4000-8000-0000000c0001';
const PRODUCT = '0c5a0000-0000-4000-8000-0000000c0002';

function harness() {
  const repository = new InMemoryGasRepository({ contracts: { [CONTRACT]: SCOPE }, products: { [PRODUCT]: SCOPE } });
  const backend = { repository, transaction: <T>(_scope: unknown, work: (tx: unknown) => Promise<T>) => work(undefined) };
  const clock = { now: () => new Date('2026-12-10T12:00:00.000Z') };
  const audits: string[] = [];
  const ctx = (scope = SCOPE): GasActorContext => ({ ...scope, actorId: 'user-SINTETICO', audit: async (event) => { audits.push(event.action); } });
  return { repository, units: new GasUnitsService({ backend, clock }), readings: new GasReadingsService({ backend, clock }), ctx, audits };
}

async function failure(promise: Promise<unknown>): Promise<Error & { code?: string; statusCode?: number }> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('era para falhar');
}

const unitInput = { contractId: CONTRACT, productId: PRODUCT, unitCode: 'INST-0001', installationType: '1' as const, consumptionClass: '03' as const,
  classDescription: null, serviceAddressCityIbge: '3550308', cClass: '0100101', meter: { equipmentType: '1' as const, meterType: '3' as const, serial: 'MED-SINT-1' } };

describe('F4-M6: leituras do medidor', () => {
  it('consumo = atual − anterior em texto decimal de 4 casas, sem float', () => {
    expect(gasConsumptionDec('1200.5', '1250.1234')).toBe('49.6234');
    expect(gasConsumptionDec('0', '0.0001')).toBe('0.0001');
    // 0,1 + 0,2 em float daria 0,30000000000000004: aqui é inteiro de décimos de milésimo.
    expect(gasConsumptionDec('0.1000', '0.4000')).toBe('0.3000');
    expect(gasConsumptionDec('9999999999998.9999', '9999999999999.9999')).toBe('1.0000');
    expect(correctedVolumeDec('50.5000', '1.0235')).toBe('51.6868');
    expect(correctedVolumeDec('50.5000', null)).toBe('50.5000');
    expect(() => gasConsumptionDec('1.12345', '2')).toThrow();
  });

  it('leitura atual menor que a anterior → 422 GAS_READING_BACKWARDS', async () => {
    const h = harness();
    const { unit } = await h.units.upsert(h.ctx(), unitInput);
    const error = await failure(h.readings.record(h.ctx(), { unitId: unit.id, previousReadOn: '2026-11-01', previousDec: '1250.0000', readOn: '2026-12-01',
      currentDec: '1200.0000', correctionFactorDec: null, nextReadOn: '2027-01-02', idempotencyKey: 'leitura-SINTETICA-volta-0001' }));
    expect(error).toMatchObject({ code: 'GAS_READING_BACKWARDS', statusCode: 422 });
  });

  it('grava a leitura com o consumo; mesma chave devolve a mesma; a próxima começa na atual da anterior', async () => {
    const h = harness();
    const { unit } = await h.units.upsert(h.ctx(), unitInput);
    const base = { unitId: unit.id, previousReadOn: '2026-11-01', previousDec: '1200.0000', readOn: '2026-12-01', currentDec: '1250.5000',
      correctionFactorDec: null, nextReadOn: '2027-01-02', idempotencyKey: 'leitura-SINTETICA-dez-0001' };
    const first = await h.readings.record(h.ctx(), base);
    expect(first).toMatchObject({ replayed: false, reading: { consumptionDec: '50.5000', previousDec: '1200.0000', currentDec: '1250.5000' } });
    expect((await h.readings.record(h.ctx(), base)).replayed).toBe(true);
    expect(await failure(h.readings.record(h.ctx(), { ...base, currentDec: '1260.0000' }))).toMatchObject({ code: 'GAS_READING_KEY_REUSED', statusCode: 409 });
    expect(await failure(h.readings.record(h.ctx(), { ...base, idempotencyKey: 'leitura-SINTETICA-jan-0001', previousReadOn: '2026-12-01', previousDec: '1249.0000',
      readOn: '2027-01-02', currentDec: '1300.0000', nextReadOn: '2027-02-01' }))).toMatchObject({ code: 'GAS_READING_PREVIOUS_MISMATCH', statusCode: 422 });
    expect(h.audits).toEqual(['fiscal.gas.unit_upsert', 'fiscal.gas.reading_record']);
  });

  it('medidor exige tipo de medidor (regra 520) e conversor não informa (regra 521); outra empresa não vê a unidade', async () => {
    const h = harness();
    expect(await failure(h.units.upsert(h.ctx(), { ...unitInput, meter: { equipmentType: '1', meterType: null, serial: 'MED-SINT-1' } })))
      .toMatchObject({ code: 'GAS_INVALID', statusCode: 422 });
    expect(await failure(h.units.upsert(h.ctx(), { ...unitInput, meter: { equipmentType: '2', meterType: '1', serial: 'CONV-SINT-1' } })))
      .toMatchObject({ code: 'GAS_INVALID', statusCode: 422 });
    const { unit } = await h.units.upsert(h.ctx(), unitInput);
    expect(await failure(h.units.get(OTHER, unit.id))).toMatchObject({ code: 'GAS_UNIT_NOT_FOUND', statusCode: 404 });
  });
});

describe('FIX-O15 (7): o item da unidade consumidora tem de ser PRODUTO (mercadoria; det.imposto.orig, MOC NFGas 1.00g)', () => {
  const SERVICE = '0c5a0000-0000-4000-8000-0000000c0003';
  const KIT = '0c5a0000-0000-4000-8000-0000000c0004';

  function typed() {
    const repository = new InMemoryGasRepository({ contracts: { [CONTRACT]: SCOPE },
      products: { [PRODUCT]: { ...SCOPE, type: 'produto' }, [SERVICE]: { ...SCOPE, type: 'servico' }, [KIT]: { ...SCOPE, type: 'kit' } } });
    const backend = { repository, transaction: <T>(_scope: unknown, work: (tx: unknown) => Promise<T>) => work(undefined) };
    const audits: string[] = [];
    const ctx: GasActorContext = { ...SCOPE, actorId: 'user-SINTETICO', audit: async (event) => { audits.push(event.action); } };
    return { repository, units: new GasUnitsService({ backend, clock: { now: () => new Date('2026-12-10T12:00:00.000Z') } }), ctx, audits };
  }

  it('serviço → 422 GAS_PRODUCT_NOT_GOODS com a mensagem do que fazer; nada gravado nem auditado', async () => {
    const h = typed();
    const error = await failure(h.units.upsert(h.ctx, { ...unitInput, productId: SERVICE }));
    expect(error).toMatchObject({ code: 'GAS_PRODUCT_NOT_GOODS', statusCode: 422, details: { productId: SERVICE, itemType: 'servico' } });
    // FIX-O16 (4): o texto diz só o que é conferido — o tipo do item no catálogo (produto/mercadoria); serviço e kit não servem.
    expect(error.message).toBe('O item da unidade consumidora tem de ser um produto (mercadoria) do catálogo; serviço e kit não servem para a NFGas. '
      + 'Escolha o produto do gás.');
    expect(h.repository.units).toHaveLength(0);
    expect(h.audits).toEqual([]);
  });

  it('kit também é recusado (a NFGas leva o gás como mercadoria); produto grava; trocar a unidade para serviço é recusado', async () => {
    const h = typed();
    expect(await failure(h.units.upsert(h.ctx, { ...unitInput, productId: KIT }))).toMatchObject({ code: 'GAS_PRODUCT_NOT_GOODS', statusCode: 422 });
    const { unit } = await h.units.upsert(h.ctx, unitInput);
    expect(unit.productId).toBe(PRODUCT);
    expect(await failure(h.units.upsert(h.ctx, { ...unitInput, productId: SERVICE, expectedRowVersion: 1 })))
      .toMatchObject({ code: 'GAS_PRODUCT_NOT_GOODS', statusCode: 422 });
    expect((await h.units.get(SCOPE, unit.id)).productId).toBe(PRODUCT);
  });

  it('item que não existe nesta empresa continua 404 GAS_PRODUCT_NOT_FOUND', async () => {
    const h = typed();
    expect(await failure(h.units.upsert(h.ctx, { ...unitInput, productId: '0c5a0000-0000-4000-8000-0000000c00ff' })))
      .toMatchObject({ code: 'GAS_PRODUCT_NOT_FOUND', statusCode: 404 });
  });
});
