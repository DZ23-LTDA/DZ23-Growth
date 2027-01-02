/**
 * R27 (REV-B6, achado 5): rotina `compradores-pela-natureza` do worker fiscal. Uma vez por dia, do mês anterior ao início da cobrança de CBS e IBS em diante, pergunta à base
 * pública de CNPJ quem são os clientes da lista `buyers-to-identify.ts` que ninguém respondeu, e grava no cadastro o que a natureza jurídica
 * decidir (com trilha). Sobra para a pessoa só o que a base não decide. Nunca troca resposta de ninguém, nunca emite nem cobra.
 */
import { AuditTrailService, DrizzleAuditTrailRepository } from '../../audit-trail/index.js';
import { ConfigService } from '../../config/config.service.js';
import { postgresFiscalPreviewContext } from '../../plugins/fiscal-preview.js';
import { cnpjNatureLookup, postgresBuyerNature } from '../origins/buyer-nature.js';
import { postgresOriginDraftDependencies } from '../origins/origin-drafts.js';
import { REFORM_CHARGE_SINCE } from '../tax-rules/index.js';
import { postgresBuyersToIdentify, unansweredBuyers } from './buyers-to-identify.js';
import { yearEndWindow } from './year-end-pending.js';

import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { BuyerNaturePort, CnpjNatureLookup } from '../origins/buyer-nature.js';
import type { ReleaseGates } from '../release-gates/index.js';
import type { BuyersToIdentifySource } from './buyers-to-identify.js';

export const BUYERS_LOOKUP_JOB = 'compradores-pela-natureza';
/** Por empresa e dia: a base é pública e o worker tem outras rotinas. */
const MAX_PER_DAY = 200;
/** Falhas seguidas que contam como base fora do ar. Limite de consultas atingido para já na primeira. */
const MAX_FAILURES = 3;
const DAY_MS = 86_400_000;

export interface BuyersLookupRuntime {
  source: BuyersToIdentifySource;
  gates: Pick<ReleaseGates, 'startsOn'>;
  learn: BuyerNaturePort['learn'];
  isDown(): boolean;
}

export function createBuyersLookupJob(build: (ctx: FinanceJobContext) => BuyersLookupRuntime, maxPerDay = MAX_PER_DAY): FinanceJob {
  return {
    name: BUYERS_LOOKUP_JOB,
    everyMs: DAY_MS,
    oncePerBusinessDay: true,
    async run(ctx) {
      const { source, gates, learn, isDown } = build(ctx);
      const { startsOn, showFrom } = yearEndWindow(gates.startsOn);
      if (ctx.today < showFrom) return { processed: 0, failed: 0 };
      const waiting = (await unansweredBuyers(source, ctx.scope, ctx.today < startsOn ? startsOn : ctx.today)).unanswered.filter((buyer) => buyer.hasCnpj);
      // Quem a base não decide continua na lista: cada dia começa de um ponto diferente, para chegar a todos mesmo quando a base limita as consultas.
      const start = startOf(Date.parse(ctx.today) / DAY_MS, waiting.length, maxPerDay);
      let processed = 0;
      for (const buyer of [...waiting.slice(start), ...waiting.slice(0, start)].slice(0, maxPerDay)) {
        await ctx.checkpoint();
        if (await learn(ctx.scope, buyer.partyId)) processed += 1;
        if (isDown()) return { processed, failed: 1 };
      }
      return { processed, failed: 0 };
    },
  };
}

/** O ponto de partida do dia. O passo não tem divisor em comum com o tamanho da lista: em dias seguidos, todo cliente é o primeiro uma vez. */
export function startOf(day: number, length: number, maxPerDay: number): number {
  const commonDivisor = (a: number, b: number): number => (b === 0 ? a : commonDivisor(b, a % b));
  let step = maxPerDay;
  while (step > 1 && commonDivisor(length, step) !== 1) step -= 1;
  return length === 0 ? 0 : (day * step) % length;
}

/** A consulta de sempre, de olho na base: parou de responder ou limitou, a rotina para até o dia seguinte. CNPJ que ela não conhece é resposta, não falha. */
export function watchLookup(lookup: CnpjNatureLookup | null): { lookup: CnpjNatureLookup | null; isDown(): boolean } {
  let failures = 0;
  return {
    isDown: () => failures >= MAX_FAILURES,
    lookup: lookup && (async (cnpj) => {
      try {
        const found = await lookup(cnpj);
        failures = 0;
        return found;
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        failures = code === 'CNPJ_NOT_FOUND' ? 0 : code === 'CNPJ_RATE_LIMITED' ? MAX_FAILURES : failures + 1;
        throw error;
      }
    }),
  };
}

export function defaultBuyersLookupRuntime(ctx: FinanceJobContext): BuyersLookupRuntime {
  const { env } = ConfigService.fromEnv();
  const clock = { now: () => new Date(ctx.now.getTime()) };
  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(ctx.database), ipSalt: env.AUDIT_IP_SALT, nodeEnv: env.NODE_ENV });
  const { lookup, isDown } = watchLookup(cnpjNatureLookup(env, clock));
  const profiles = postgresFiscalPreviewContext({ database: ctx.database }, clock);
  const { headOffice } = postgresOriginDraftDependencies(ctx.database, clock);
  return {
    source: postgresBuyersToIdentify(ctx.database, { headOffice, profileAt: (scope, establishmentId, on, asOf) => profiles.profileAt(scope, establishmentId, on, asOf) }, clock),
    gates: { startsOn: REFORM_CHARGE_SINCE }, isDown, learn: (scope, partyId) => postgresBuyerNature(ctx.database, () => lookup, trail).learn(scope, partyId),
  };
}

export const buyersLookupFiscalJob: FinanceJob = createBuyersLookupJob(defaultBuyersLookupRuntime);
