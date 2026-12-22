/**
 * F5-B7: período dos indicadores pela DATA DE NEGÓCIO no fuso da empresa (ADR-0002 D-01; `companies.timezone`, como a rotina de
 * validade da B3 decidiu no lugar do estabelecimento). `from`/`to` são datas AAAA-MM-DD inclusivas; os instantes são o começo
 * do dia `from` e o começo do dia seguinte ao `to` no relógio da empresa (fim exclusivo). Sem período: os últimos 30 dias de
 * negócio até hoje. Teto de 366 dias (erro claro); fim depois de hoje é recusado (o dia ainda não aconteceu). Relógio injetado.
 */
import { businessToday, zonedInstant } from '../../../../shared/src/business-date.js';
import { InventoryAnalyticsError } from './analytics.types.js';

import type { AnalyticsPeriod } from './analytics.types.js';

export const ANALYTICS_MAX_DAYS = 366;
export const ANALYTICS_DEFAULT_DAYS = 30;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/u;
const DAY_MS = 86_400_000;

function dayNumber(date: string): number {
  const match = ISO_DATE.exec(date);
  if (!match) throw new InventoryAnalyticsError('INVENTORY_ANALYTICS_PERIOD_INVALID');
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const value = Date.UTC(year, month - 1, day);
  const back = new Date(value);
  if (back.getUTCFullYear() !== year || back.getUTCMonth() !== month - 1 || back.getUTCDate() !== day) {
    throw new InventoryAnalyticsError('INVENTORY_ANALYTICS_PERIOD_INVALID', `A data ${date} não existe no calendário. Confira o dia e o mês.`);
  }
  return value / DAY_MS;
}

const dateOf = (days: number): string => new Date(days * DAY_MS).toISOString().slice(0, 10);

export function resolveAnalyticsPeriod(input: { from?: string; to?: string }, timeZone: string, now: Date): AnalyticsPeriod {
  const today = businessToday(now, timeZone);
  const todayNumber = dayNumber(today);
  const toNumber = input.to === undefined ? todayNumber : dayNumber(input.to);
  const fromNumber = input.from === undefined ? toNumber - (ANALYTICS_DEFAULT_DAYS - 1) : dayNumber(input.from);
  if (fromNumber > toNumber) {
    throw new InventoryAnalyticsError('INVENTORY_ANALYTICS_PERIOD_INVALID', 'O início do período vem depois do fim. Troque as datas e consulte de novo.');
  }
  if (toNumber > todayNumber) {
    throw new InventoryAnalyticsError('INVENTORY_ANALYTICS_PERIOD_INVALID', `O fim do período (${dateOf(toNumber)}) ainda não chegou na data da empresa (hoje é ${today}). Escolha um fim até hoje.`);
  }
  const days = toNumber - fromNumber + 1;
  if (days > ANALYTICS_MAX_DAYS) {
    throw new InventoryAnalyticsError('INVENTORY_ANALYTICS_PERIOD_TOO_LONG', `Período de ${days} dias: o máximo é ${ANALYTICS_MAX_DAYS}. Divida a consulta em períodos menores.`);
  }
  const from = dateOf(fromNumber);
  const to = dateOf(toNumber);
  return {
    from, to, days, timeZone, today,
    fromInstant: zonedInstant(from, 0, timeZone).toISOString(),
    toInstantExclusive: zonedInstant(dateOf(toNumber + 1), 0, timeZone).toISOString(),
  };
}
