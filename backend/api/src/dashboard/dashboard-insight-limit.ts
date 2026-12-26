/**
 * F7-FIX-SEG-3 (M4) e F7-LOTE-IA: limite da análise do painel, a consulta que gasta IA paga. Janelas de 1 hora somadas entre os processos no Redis:
 * por empresa, pelas IAs conectadas juntas e por conexão. As IAs juntas ficam abaixo do limite da empresa, e o que sobra é da tela. Redis fora do
 * ar: não há análise nova até ele voltar. A resposta já guardada e os números do painel continuam.
 */
import { currentAuditOrigin } from '../audit-trail/audit-origin.js';

import type { DashboardInsightScope } from './dashboard-insight.service.js';
import type { RateAnswer, RateWindowStore } from '../public-api/v1/rate-limit.js';

/** Análises por hora. Cada uma faz de 1 a 3 chamadas ao modelo. */
export const INSIGHT_LIMITS: Readonly<{ perCompany: number; allConnections: number; perConnection: number }> = Object.freeze({ perCompany: 60, allConnections: 40, perConnection: 15 });
const HOUR_MS = 3_600_000;

export class DashboardInsightLimitError extends Error {
  readonly code = 'DASHBOARD_INSIGHT_LIMIT';
  readonly statusCode = 429;
  readonly responseHeaders: { 'retry-after': string };

  constructor(who: string, limit: number, resetMs: number) {
    const minutes = Math.max(1, Math.ceil(resetMs / 60_000));
    super(`${who} ${limit} análises do painel nesta hora, que é o limite. Tente de novo em ${minutes} ${minutes === 1 ? 'minuto' : 'minutos'}. Os números do painel continuam disponíveis.`);
    this.name = 'DashboardInsightLimitError';
    this.responseHeaders = { 'retry-after': String(Math.max(1, Math.ceil(resetMs / 1_000))) };
  }
}

/** `true`: pode gastar. `false`: sem Redis não há como contar, e a Sofia aparece fora do ar. Passou do limite: lança. */
export function createInsightLimit(store: RateWindowStore, options: { onUnavailable?: (error: unknown) => void } = {}): (scope: DashboardInsightScope) => Promise<boolean> {
  return async ({ tenantId, companyId }) => {
    const connectionId = currentAuditOrigin()?.connectionId;
    const base = `dz23:analise:{${tenantId}:${companyId}}`;
    const windows = [
      ...(connectionId ? [
        { who: 'Esta conexão já pediu', key: `${base}:conexao:${connectionId}`, limit: INSIGHT_LIMITS.perConnection },
        { who: 'As IAs conectadas à empresa já pediram', key: `${base}:conexoes`, limit: INSIGHT_LIMITS.allConnections },
      ] : []),
      { who: 'A empresa já pediu', key: `${base}:empresa`, limit: INSIGHT_LIMITS.perCompany },
    ];
    let answer: RateAnswer;
    try {
      answer = await store.consume(windows.map(({ key, limit }) => ({ key, limit })), HOUR_MS, 1);
    } catch (error) {
      options.onUnavailable?.(error);
      return false;
    }
    if (answer.blocked === null) return true;
    const { who, limit } = windows[answer.blocked]!;
    throw new DashboardInsightLimitError(who, limit, answer.windows[answer.blocked]!.resetMs || HOUR_MS);
  };
}
