/**
 * F2-D2: serviço dos índices de reajuste. Lê o cache (`index_rates`), pede ao provedor SÓ o trecho
 * que falta e, quando o store grava (agendador), guarda o que veio. Mês sem valor → `{ missing }`
 * com os meses; nunca assume zero (risco 5 do plano). Provedor fora do ar ou desligado → também
 * `{ missing }`, com o código do erro em `providerError`, para o reajuste ser adiado e avisado (D4).
 */
import {
  IndexRateProviderError,
  accumulatePercents,
  isCompetence,
  isIndexCode,
  lastMonths,
  normalizePercent,
  type IndexCode,
  type IndexRateErrorCode,
  type IndexRateMonth,
  type IndexRateProvider,
  type IndexRateSource,
} from './index-rate.port.js';
import { isIndexRatesWriter, type IndexRatesReader } from './index-rates.repository.js';

export type AccumulatedIndex = { percent: string; months: string[] };
export type MissingIndex = { missing: string[]; providerError?: IndexRateErrorCode };

export interface IndexRatesServiceOptions {
  store: IndexRatesReader;
  /** null quando INDEX_RATES_PROVIDER=none: só o que já está no cache vale. */
  provider: IndexRateProvider | null;
  /** Fonte gravada no cache junto do que vier do provedor. */
  source: IndexRateSource | null;
  now?: () => Date;
}

export class IndexRatesService {
  private readonly store: IndexRatesReader;
  private readonly provider: IndexRateProvider | null;
  private readonly source: IndexRateSource | null;
  private readonly now: () => Date;

  constructor(options: IndexRatesServiceOptions) {
    this.store = options.store;
    this.provider = options.provider;
    this.source = options.source;
    this.now = options.now ?? (() => new Date());
  }

  /** Acumulado dos 12 meses que terminam em `endingCompetence` (inclusive), 6 casas. */
  async accumulated12m(index: IndexCode, endingCompetence: string): Promise<AccumulatedIndex | MissingIndex> {
    if (!isIndexCode(index)) throw new Error('INDEX_CODE_INVALID');
    if (!isCompetence(endingCompetence)) throw new Error('INDEX_MONTH_INVALID');
    const months = lastMonths(endingCompetence, 12);
    const result = await this.monthly(index, months);
    if ('missing' in result) return result;
    return { percent: accumulatePercents(months.map((month) => result.values.get(month)!)), months };
  }

  private async monthly(index: IndexCode, months: string[]): Promise<{ values: Map<string, string> } | MissingIndex> {
    const values = new Map<string, string>();
    for (const row of await this.store.find(index, months)) {
      if (months.includes(row.month)) values.set(row.month, row.percent);
    }
    let absent = months.filter((month) => !values.has(month));
    if (absent.length === 0) return { values };
    if (!this.provider) return { missing: absent, providerError: 'INDEX_RATES_NOT_CONFIGURED' };

    let fetched: IndexRateMonth[];
    try {
      // Só o trecho que falta (do primeiro ao último mês ausente), num pedido.
      fetched = await this.provider.monthly(index, absent[0]!, absent[absent.length - 1]!);
    } catch (error) {
      if (error instanceof IndexRateProviderError) return { missing: absent, providerError: error.code };
      throw error;
    }

    const fresh: IndexRateMonth[] = [];
    const seen = new Set<string>();
    for (const row of fetched) {
      if (!absent.includes(row.month) || seen.has(row.month)) continue;
      const percent = normalizePercent(row.percent);
      // Valor que não é número nunca vira zero: o lote inteiro é descartado e nada é gravado.
      if (percent === null) return { missing: absent, providerError: 'INDEX_PROVIDER_INVALID_RESPONSE' };
      seen.add(row.month);
      fresh.push({ month: row.month, percent });
    }
    for (const row of fresh) values.set(row.month, row.percent);
    if (fresh.length > 0 && this.source && isIndexRatesWriter(this.store)) {
      await this.store.save(index, fresh, this.source, this.now().toISOString());
    }
    absent = months.filter((month) => !values.has(month));
    return absent.length === 0 ? { values } : { missing: absent };
  }
}
