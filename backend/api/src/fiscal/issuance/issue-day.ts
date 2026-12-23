/**
 * FIX-R27-W1 (R-27-25): o dia em que a nota sai, no fuso do ESTABELECIMENTO, para a trava da Reforma (`release-gates/`, que não lê
 * relógio nem banco), e o aviso dela nas prévias.
 *
 * O fuso só é lido quando pode mudar a resposta: enquanto nenhum fuso do mundo chegou à data de início da trava, a emissão de 2026
 * segue sem nenhuma consulta a mais.
 */
import { DEFAULT_BUSINESS_TIME_ZONE, businessDateOf } from '../../../../shared/src/business-date.js';
import { readEstablishmentTimeZone } from '../../establishments/establishment.repository.js';
import { EstablishmentError } from '../../establishments/establishment.types.js';
import { productionReleaseGates } from '../release-gates/index.js';

import type { DatabaseTransaction } from '../../database/index.js';
import type { ReleaseGates } from '../release-gates/index.js';
import type { FiscalScope } from './fiscal-document.types.js';

export interface IssueTimeZoneReader<Tx = unknown> {
  of(tx: Tx, scope: FiscalScope, establishmentId: string): Promise<string>;
}

const isDatabaseTransaction = (tx: unknown): tx is DatabaseTransaction =>
  typeof tx === 'object' && tx !== null && typeof (tx as { execute?: unknown }).execute === 'function';

/** Postgres: `company_establishments.time_zone`. Sem o estabelecimento, ou em memória: o fuso padrão (quem compõe a nota recusa depois). */
export const issueTimeZones: IssueTimeZoneReader = {
  async of(tx, scope, establishmentId) {
    if (!isDatabaseTransaction(tx)) return DEFAULT_BUSINESS_TIME_ZONE;
    try {
      return await readEstablishmentTimeZone(tx, scope, establishmentId);
    } catch (error) {
      if (error instanceof EstablishmentError && error.code === 'ESTABLISHMENT_NOT_FOUND') return DEFAULT_BUSINESS_TIME_ZONE;
      throw error;
    }
  },
};

/** Maior avanço de um fuso sobre o UTC. */
const EARTH_AHEAD_MS = 14 * 60 * 60 * 1000;

/** Já é `startsOn` em algum lugar do mundo? Antes disso o fuso não muda a resposta da trava. */
export function issueDayMatters(startsOn: string, now: Date): boolean {
  return new Date(now.getTime() + EARTH_AHEAD_MS).toISOString().slice(0, 10) >= startsOn;
}

/** Dia (AAAA-MM-DD) em que a nota sai. */
export const issueDayOf = (now: Date, timeZone: string = DEFAULT_BUSINESS_TIME_ZONE): string => businessDateOf(now, timeZone);

export type ReleaseNoticeQuestion = Omit<Parameters<ReleaseGates['screen']>[0], 'issuedOn'> & { establishmentId: string };
/** O aviso da trava para a prévia, pronto para a lista de avisos: vazio quando nada trava. */
export type ReleaseNotice = (scope: FiscalScope, question: ReleaseNoticeQuestion) => Promise<string[]>;

type ScopedDatabase = { withTenantScope<T>(scope: FiscalScope, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> };

/**
 * Hoje no estabelecimento, para o que só INFORMA (avisos e a situação da trava). Se o fuso não puder ser lido agora, vale o padrão: o
 * aviso não derruba a prévia, e quem decide a emissão (`FiscalIssuanceService`) lê o fuso de novo e não tem esta saída.
 */
export function issueDayReader(database: ScopedDatabase, clock: { now(): Date }): (scope: FiscalScope, establishmentId: string) => Promise<string> {
  return async (scope, establishmentId) => {
    const now = clock.now();
    if (!issueDayMatters(productionReleaseGates.startsOn, now)) return issueDayOf(now);
    const timeZone = await database.withTenantScope(scope, (tx) => issueTimeZones.of(tx, scope, establishmentId)).catch(() => undefined);
    return issueDayOf(now, timeZone);
  };
}

/** Para as rotas de prévia: pergunta à trava de produção com o dia de hoje no estabelecimento. */
export function releaseNotices(database: ScopedDatabase, clock: { now(): Date }): ReleaseNotice {
  const today = issueDayReader(database, clock);
  return async (scope, { establishmentId, ...question }) => {
    const answer = productionReleaseGates.screen({ ...question, issuedOn: await today(scope, establishmentId) });
    return answer.open ? [] : [`${answer.message} ${answer.nextStep}`];
  };
}

/** O sinal que a prévia leva junto com o aviso da trava, para a tela não oferecer a confirmação; sem aviso, nada muda na resposta. */
export const blockedBy = (notices: readonly string[]): { blocked?: true } => (notices.length > 0 ? { blocked: true } : {});
