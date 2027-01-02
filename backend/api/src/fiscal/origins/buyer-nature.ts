/**
 * R27 (REV-B6, achado 5): o cadastro não diz se a empresa que compra é órgão público. Antes de perguntar à pessoa, a base pública de CNPJ
 * responde pela natureza jurídica, e a resposta fica no cadastro (só onde ninguém respondeu, com trilha). Base fora do ar, CNPJ desconhecido
 * ou natureza que não decide: `null`, e a pergunta continua valendo. Nunca lança por causa da consulta.
 */
import { and, eq, isNull } from 'drizzle-orm';

import { buyerTypeFromLegalNature } from '../../../../shared/src/public-buyer.js';
import { auditSinkOf, recordAuditMaybeInForeignTransaction } from '../../audit-trail/index.js';
import { isLoopbackUrl } from '../../config/env.js';
import { parties } from '../../parties/parties.schema.js';
import { CnpjLookupCache, lookupCnpj } from '../../public-lookups/cnpj.lookup.js';

import type { BuyerType } from '../../../../shared/src/public-buyer.js';
import type { AuditSink } from '../../audit-trail/index.js';
import type { DatabaseService } from '../../database/index.js';
import type { CnpjLookupResult } from '../../public-lookups/cnpj.lookup.js';
import type { FiscalScope } from '../issuance/fiscal-document.types.js';
import type { TaxClock } from '../tax-rules/tax-rule.types.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';

export interface BuyerNaturePort { learn(scope: FiscalScope, partyId: string): Promise<BuyerType | null> }

export type CnpjNatureLookup = (cnpj: string) => Promise<Pick<CnpjLookupResult, 'legalNature'> & { address: Pick<CnpjLookupResult['address'], 'state'> }>;

const ACTOR = 'sistema:comprador';
/** A venda está esperando: passou disto, pergunta à pessoa. */
const TIMEOUT_MS = 3_000;
/** CNPJ que a base não respondeu: não segura cada nova prévia da mesma venda. */
const RETRY_AFTER_MS = 10 * 60_000;
const MAX_FAILURES = 1_000;

interface LookupEnv { NODE_ENV: string; CNPJ_LOOKUP_BASE_URL: string; CNPJ_LOOKUP_ALLOW_LOOPBACK: boolean }

/** A mesma consulta da tela de cadastro. Em teste não há rede: só com a base local ligada de propósito. */
export function cnpjNatureLookup(env: LookupEnv, clock: TaxClock): CnpjNatureLookup | null {
  const loopback = env.CNPJ_LOOKUP_ALLOW_LOOPBACK && env.NODE_ENV !== 'production' && isLoopbackUrl(env.CNPJ_LOOKUP_BASE_URL);
  if (env.NODE_ENV === 'test' && !loopback) return null;
  const cache = new CnpjLookupCache();
  const failed = new Map<string, number>();
  return async (cnpj) => {
    if ((failed.get(cnpj) ?? 0) > clock.now().getTime()) throw new Error('CNPJ_LOOKUP_WAITING');
    try {
      return await lookupCnpj(cnpj, { baseUrl: env.CNPJ_LOOKUP_BASE_URL, cache, timeoutMs: TIMEOUT_MS, ...(loopback ? { fetch: (input, init) => fetch(input, init) } : {}) });
    } catch (error) {
      if (failed.size >= MAX_FAILURES) failed.clear();
      failed.set(cnpj, clock.now().getTime() + RETRY_AFTER_MS);
      throw error;
    }
  };
}

const lookups = new WeakMap<FastifyInstance, CnpjNatureLookup | null>();

/** Uma consulta por app: a memória das respostas vale para vendas, CRM, caixa, ordem de serviço e contratos. Lida na hora, como o emissor. */
export function appBuyerNature(app: FastifyInstance, clock: TaxClock): BuyerNaturePort {
  return postgresBuyerNature(app.database, () => {
    if (!lookups.has(app)) lookups.set(app, app.hasDecorator('config') ? cnpjNatureLookup(app.config.env, clock) : null);
    return lookups.get(app)!;
  }, auditSinkOf(app));
}

export function postgresBuyerNature(database: DatabaseService, lookup: () => CnpjNatureLookup | null, audit: AuditSink | undefined): BuyerNaturePort {
  const request = { id: ACTOR, ip: undefined, authenticated: false } as unknown as FastifyRequest;
  return {
    async learn(scope, partyId) {
      const ask = lookup();
      if (!ask) return null;
      const mine = and(eq(parties.tenantId, scope.tenantId), eq(parties.companyId, scope.companyId), eq(parties.id, partyId), eq(parties.kind, 'pj'), isNull(parties.deletedAt), isNull(parties.anonymizedAt));
      const [party] = await database.withTenantScope(scope, (tx) => tx.select({ kind: parties.documentKind, cnpj: parties.documentValue, buyerType: parties.buyerType }).from(parties).where(mine));
      if (!party || party.buyerType) return party?.buyerType ?? null;
      if (party.kind !== 'cnpj' || !party.cnpj) return null;
      const { cnpj } = party;
      const found = await ask(cnpj).catch(() => null);
      const buyerType = found && buyerTypeFromLegalNature(found.legalNature, found.address.state);
      if (!buyerType) return null;
      return database.withTenantScope(scope, async (tx) => {
        const saved = await tx.update(parties).set({ buyerType, updatedBy: ACTOR }).where(and(mine, eq(parties.tenantId, scope.tenantId), eq(parties.companyId, scope.companyId), eq(parties.documentValue, cnpj), isNull(parties.buyerType))).returning({ id: parties.id });
        if (saved.length > 0) {
          if (audit) {
            await recordAuditMaybeInForeignTransaction(audit, request, { action: 'party.update', resource: 'parties', recordId: partyId, actorKind: 'system', actorId: ACTOR, scope,
              summary: 'Tipo de comprador preenchido pela natureza jurídica do CNPJ na base pública', before: { buyerType: null }, after: { buyerType } }, tx);
          }
          return buyerType;
        }
        // Alguém respondeu (ou trocou o CNPJ) enquanto a base respondia: vale o que está no cadastro.
        const [current] = await tx.select({ buyerType: parties.buyerType }).from(parties).where(mine);
        return current?.buyerType ?? null;
      });
    },
  };
}