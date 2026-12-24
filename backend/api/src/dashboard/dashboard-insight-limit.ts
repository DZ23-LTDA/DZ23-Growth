/**
 * F7-FIX-SEG-3 (M4): limite da análise do painel, a consulta que gasta IA paga. Conta por empresa e, quando quem pede é uma IA conectada, também
 * por conexão, em janelas de 1 hora somadas entre os processos no Redis. Redis fora do ar: cada processo conta sozinho com um terço do limite.
 */
import { currentAuditOrigin } from '../audit-trail/audit-origin.js';
import { MemoryRateWindowStore } from '../public-api/v1/rate-limit.js';

import type { DashboardInsightScope } from './dashboard-insight.service.js';
import type { RateWindowStore } from '../public-api/v1/rate-limit.js';

/** Análises por hora. Cada uma faz de 1 a 3 chamadas ao modelo. */
export const INSIGHT_LIMITS: Readonly<{ perCompany: number; perConnection: number }> = Object.freeze({ perCompany: 60, perConnection: 15 });
const HOUR_MS = 3_600_000;
const LOCAL_SHARE = 3;

export class DashboardInsightLimitError extends Error {
  readonly code = 'DASHBOARD_INSIGHT_LIMIT';
  readonly statusCode = 429;
  readonly responseHeaders: { 'retry-after': string };

  constructor(who: string, limit: number, resetMs: number) {
    const minutes = Math.max(1, Math.ceil(resetMs / 60_000));
    super(`${who} já pediu ${limit} análises do painel nesta hora, que é o limite. Tente de novo em ${minutes} ${minutes === 1 ? 'minuto' : 'minutos'}. Os números do painel continuam disponíveis.`);
    this.name = 'DashboardInsightLimitError';
    this.responseHeaders = { 'retry-after': String(Math.max(1, Math.ceil(resetMs / 1_000))) };
  }
}

export function createInsightLimit(store: RateWindowStore, options: { now?: () => number; onDegraded?: (error: unknown) => void } = {}): (scope: DashboardInsightScope) => Promise<void> {
  const local = new MemoryRateWindowStore(options.now);
  return async ({ tenantId, companyId }) => {
    const connectionId = currentAuditOrigin()?.connectionId;
    const base = `dz23:analise:{${tenantId}:${companyId}}`;
    const windows = [
      ...(connectionId ? [{ who: 'Esta conexão', key: `${base}:conexao:${connectionId}`, limit: INSIGHT_LIMITS.perConnection }] : []),
      { who: 'A empresa', key: `${base}:empresa`, limit: INSIGHT_LIMITS.perCompany },
    ];
    let used = windows;
    let answer;
    try {
      answer = await store.consume(windows.map(({ key, limit }) => ({ key, limit })), HOUR_MS, 1);
    } catch (error) {
      options.onDegraded?.(error);
      used = windows.map((window) => ({ ...window, limit: Math.floor(window.limit / LOCAL_SHARE) }));
      answer = await local.consume(used, HOUR_MS, 1);
    }
    if (answer.blocked === null) return;
    const { who, limit } = used[answer.blocked]!;
    throw new DashboardInsightLimitError(who, limit, answer.windows[answer.blocked]!.resetMs || HOUR_MS);
  };
}