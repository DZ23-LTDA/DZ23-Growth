import { describe, expect, it } from 'vitest';

import {
  InMemoryIndexRatesStore,
  IndexRateProviderError,
  IndexRatesService,
  accumulatePercents,
  lastMonths,
  monthsBetween,
  normalizePercent,
  type IndexCode,
  type IndexRateMonth,
  type IndexRateProvider,
  type IndexRatesReader,
} from '../api/src/integrations/index-rates/index.js';

/*
 * F2-D2: serviço de índices de reajuste. Acumulado de 12 meses Π(1+p) − 1 em decimal exato (6
 * casas), com cache na tabela index_rates: o que já está gravado não volta ao provedor. Mês ausente
 * → { missing } com os meses; NUNCA assume zero.
 */

class FakeProvider implements IndexRateProvider {
  readonly calls: Array<{ index: IndexCode; from: string; to: string }> = [];
  error: IndexRateProviderError | null = null;

  constructor(private readonly data: Record<string, string>) {}

  async monthly(index: IndexCode, from: string, to: string): Promise<IndexRateMonth[]> {
    this.calls.push({ index, from, to });
    if (this.error) throw this.error;
    return monthsBetween(from, to)
      .filter((month) => this.data[`${index}:${month}`] !== undefined)
      .map((month) => ({ month, percent: this.data[`${index}:${month}`]! }));
  }
}

function twelve(index: IndexCode, percent: string, ending = '2027-12'): Record<string, string> {
  return Object.fromEntries(lastMonths(ending, 12).map((month) => [`${index}:${month}`, percent]));
}

const NOW = () => new Date('2027-12-20T12:00:00.000Z');

describe('meses e percentuais', () => {
  it('lastMonths devolve os 12 meses terminando na competência, em ordem', () => {
    expect(lastMonths('2027-03', 12)).toEqual([
      '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09',
      '2026-10', '2026-11', '2026-12', '2027-01', '2027-02', '2027-03',
    ]);
  });

  it('monthsBetween atravessa a virada do ano e recusa intervalo invertido ou mês inválido', () => {
    expect(monthsBetween('2026-11', '2027-02')).toEqual(['2026-11', '2026-12', '2027-01', '2027-02']);
    expect(() => monthsBetween('2027-02', '2027-01')).toThrow('INDEX_MONTH_RANGE_INVALID');
    expect(() => monthsBetween('2027-00', '2027-01')).toThrow('INDEX_MONTH_INVALID');
  });

  it('normalizePercent aceita vírgula, sinal e zeros à direita; recusa texto e número grande', () => {
    expect(normalizePercent('1,23')).toBe('1.23');
    expect(normalizePercent('0.420000')).toBe('0.42');
    expect(normalizePercent('-0.02')).toBe('-0.02');
    expect(normalizePercent('+0.50')).toBe('0.5');
    expect(normalizePercent('0.00')).toBe('0');
    expect(normalizePercent('-0.00')).toBe('0');
    expect(normalizePercent(' 0.42 ')).toBe('0.42');
    for (const bad of ['', 'abc', '1.2.3', '1e2', '0.1234567', '1000', 'NaN', '1,2,3']) expect(normalizePercent(bad), bad).toBeNull();
  });

  it('acumulado de 12 meses de 0,5 % → 6.167781 (sem float)', () => {
    expect(accumulatePercents(Array(12).fill('0.5'))).toBe('6.167781');
  });

  it('acumulado com mês negativo e arredondamento pela NBR 5891 (F3-FIX9, L-11: empate → par), 6 casas', () => {
    expect(accumulatePercents(['0.42', '-0.02'])).toBe('0.399916');
    expect(accumulatePercents(['1'])).toBe('1.000000');
    expect(accumulatePercents(['-1', '-1'])).toBe('-1.990000');
    expect(accumulatePercents([])).toBe('0.000000');
    // 1.000001 × 1.000001 − 1 = 0.000002000001 % → 6 casas: 0.000002
    expect(accumulatePercents(['0.000001', '0.000001'])).toBe('0.000002');
    // 0,01 % e 0,005 % → 0.0150005 % exatos: empate → par (0,015000; antes, longe do zero, 0,015001)
    expect(accumulatePercents(['0.01', '0.005'])).toBe('0.015000');
    expect(accumulatePercents(['-0.01', '0.005'])).toBe('-0.005000');
  });
});

describe('IndexRatesService.accumulated12m', () => {
  it('12 meses completos → acumulado certo e a lista dos meses usados', async () => {
    const provider = new FakeProvider(twelve('ipca', '0.5'));
    const service = new IndexRatesService({ store: new InMemoryIndexRatesStore(), provider, source: 'simulador', now: NOW });
    expect(await service.accumulated12m('ipca', '2027-12')).toEqual({ percent: '6.167781', months: lastMonths('2027-12', 12) });
  });

  it('um mês faltando → missing com o mês (nunca zero)', async () => {
    const data = twelve('igpm', '0.5');
    delete data['igpm:2027-03'];
    const service = new IndexRatesService({ store: new InMemoryIndexRatesStore(), provider: new FakeProvider(data), source: 'simulador', now: NOW });
    expect(await service.accumulated12m('igpm', '2027-12')).toEqual({ missing: ['2027-03'] });
  });

  it('cache em index_rates evita a segunda chamada ao provedor', async () => {
    const provider = new FakeProvider(twelve('inpc', '0.5'));
    const store = new InMemoryIndexRatesStore();
    const service = new IndexRatesService({ store, provider, source: 'bcb-sgs', now: NOW });
    await service.accumulated12m('inpc', '2027-12');
    expect(provider.calls).toHaveLength(1);
    expect(store.rows()).toHaveLength(12);
    expect(store.rows()[0]).toEqual({ index: 'inpc', month: '2027-01', percent: '0.5', source: 'bcb-sgs', fetchedAt: '2027-12-20T12:00:00.000Z' });
    expect(await service.accumulated12m('inpc', '2027-12')).toEqual({ percent: '6.167781', months: lastMonths('2027-12', 12) });
    expect(provider.calls).toHaveLength(1);
  });

  it('com parte em cache, pede ao provedor só o trecho que falta', async () => {
    const store = new InMemoryIndexRatesStore();
    await store.save('ipca', lastMonths('2027-10', 10).map((month) => ({ month, percent: '0.5' })), 'bcb-sgs', '2027-11-01T00:00:00.000Z');
    const provider = new FakeProvider(twelve('ipca', '0.5'));
    const service = new IndexRatesService({ store, provider, source: 'bcb-sgs', now: NOW });
    expect(await service.accumulated12m('ipca', '2027-12')).toEqual({ percent: '6.167781', months: lastMonths('2027-12', 12) });
    expect(provider.calls).toEqual([{ index: 'ipca', from: '2027-11', to: '2027-12' }]);
  });

  it('mês ainda não publicado não é gravado e volta a ser pedido na próxima vez', async () => {
    const data = twelve('ipca', '0.5');
    delete data['ipca:2027-12'];
    const provider = new FakeProvider(data);
    const store = new InMemoryIndexRatesStore();
    const service = new IndexRatesService({ store, provider, source: 'bcb-sgs', now: NOW });
    expect(await service.accumulated12m('ipca', '2027-12')).toEqual({ missing: ['2027-12'] });
    expect(store.rows()).toHaveLength(11);
    expect(await service.accumulated12m('ipca', '2027-12')).toEqual({ missing: ['2027-12'] });
    expect(provider.calls.at(-1)).toEqual({ index: 'ipca', from: '2027-12', to: '2027-12' });
  });

  it('provedor fora do ar → missing com o código do erro (nunca zero)', async () => {
    const provider = new FakeProvider(twelve('ipca', '0.5'));
    provider.error = new IndexRateProviderError('INDEX_PROVIDER_TIMEOUT', 'demorou', 504);
    const service = new IndexRatesService({ store: new InMemoryIndexRatesStore(), provider, source: 'bcb-sgs', now: NOW });
    expect(await service.accumulated12m('ipca', '2027-12')).toEqual({ missing: lastMonths('2027-12', 12), providerError: 'INDEX_PROVIDER_TIMEOUT' });
  });

  it('sem provedor (INDEX_RATES_PROVIDER=none): usa só o cache; faltando → INDEX_RATES_NOT_CONFIGURED', async () => {
    const store = new InMemoryIndexRatesStore();
    await store.save('ipca', lastMonths('2027-12', 12).map((month) => ({ month, percent: '0.5' })), 'bcb-sgs', '2027-12-01T00:00:00.000Z');
    const complete = new IndexRatesService({ store, provider: null, source: null, now: NOW });
    expect(await complete.accumulated12m('ipca', '2027-12')).toEqual({ percent: '6.167781', months: lastMonths('2027-12', 12) });
    const empty = new IndexRatesService({ store: new InMemoryIndexRatesStore(), provider: null, source: null, now: NOW });
    expect(await empty.accumulated12m('ipca', '2027-12')).toEqual({ missing: lastMonths('2027-12', 12), providerError: 'INDEX_RATES_NOT_CONFIGURED' });
  });

  it('leitura só (app na API): calcula com o provedor, mas não grava', async () => {
    const reads: string[][] = [];
    const reader: IndexRatesReader = {
      async find(_index, months) {
        reads.push([...months]);
        return [];
      },
    };
    const provider = new FakeProvider(twelve('ipca', '0.5'));
    const service = new IndexRatesService({ store: reader, provider, source: 'bcb-sgs', now: NOW });
    expect(await service.accumulated12m('ipca', '2027-12')).toEqual({ percent: '6.167781', months: lastMonths('2027-12', 12) });
    expect(reads).toHaveLength(1);
  });

  it('provedor devolvendo mês fora do pedido ou repetido não entra no cálculo', async () => {
    const provider: IndexRateProvider = {
      async monthly(_index, from, to) {
        return [
          ...monthsBetween(from, to).map((month) => ({ month, percent: '0.5' })),
          { month: '2020-01', percent: '50' },
          { month: from, percent: '99' },
        ];
      },
    };
    const store = new InMemoryIndexRatesStore();
    const service = new IndexRatesService({ store, provider, source: 'bcb-sgs', now: NOW });
    expect(await service.accumulated12m('ipca', '2027-12')).toEqual({ percent: '6.167781', months: lastMonths('2027-12', 12) });
    expect(store.rows().map((row) => row.month)).toEqual(lastMonths('2027-12', 12));
  });

  it('provedor com valor que não é número → missing com INDEX_PROVIDER_INVALID_RESPONSE e nada gravado', async () => {
    const data = twelve('ipca', '0.5');
    data['ipca:2027-06'] = 'abc';
    const store = new InMemoryIndexRatesStore();
    const service = new IndexRatesService({ store, provider: new FakeProvider(data), source: 'bcb-sgs', now: NOW });
    expect(await service.accumulated12m('ipca', '2027-12')).toEqual({ missing: lastMonths('2027-12', 12), providerError: 'INDEX_PROVIDER_INVALID_RESPONSE' });
    expect(store.rows()).toEqual([]);
  });

  it('competência inválida ou índice desconhecido → erro de programação', async () => {
    const service = new IndexRatesService({ store: new InMemoryIndexRatesStore(), provider: null, source: null, now: NOW });
    await expect(service.accumulated12m('ipca', '2027-13')).rejects.toThrow('INDEX_MONTH_INVALID');
    await expect(service.accumulated12m('selic' as IndexCode, '2027-12')).rejects.toThrow('INDEX_CODE_INVALID');
  });
});
