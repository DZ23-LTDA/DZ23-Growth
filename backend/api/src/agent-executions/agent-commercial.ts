import { and, eq, inArray, isNull } from 'drizzle-orm';

import { applyBp } from '../../../shared/src/money.js';
import { crmOpportunities } from '../crm/crm.schema.js';
import { CrmService, drizzleCrmStore, postgresCrmLookups } from '../crm/crm.service.js';
import { DrizzlePartiesRepository } from '../parties/parties.repository.js';
import { AuditWriteError, recordAuditMaybeInForeignTransaction } from '../audit-trail/audit-writer.js';

import type { FastifyRequest } from 'fastify';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { CrmContext, CrmLookups, CrmQuoteGateway, CrmStore } from '../crm/crm.service.js';
import type { CrmOpportunity, CrmScope } from '../crm/crm.types.js';
import type { DatabaseService } from '../database/index.js';
import type { Party } from '../parties/parties.types.js';
import type { AgentToolContext } from './agent-tool.types.js';

/**
 * F2-I2: o que as ferramentas internas de agente leem e gravam do domínio comercial NOVO. O negócio
 * antigo (`workspace_records`, recurso `deals`) virou oportunidade do funil (`crm_opportunities`,
 * mesmo id, E3); o cliente virou pessoa (`parties`).
 */
export type AgentOpportunity = Pick<CrmOpportunity, 'id' | 'ownerId'> & Partial<CrmOpportunity>;

export interface AgentOpportunities {
  get(scope: CrmScope, id: string): Promise<AgentOpportunity | null>;
  getMany(scope: CrmScope, ids: readonly string[]): Promise<AgentOpportunity[]>;
  /** Aplica o desconto no valor da oportunidade, com o motivo nas observações e auditoria `crm.*` na transação. `null`: não existe. */
  applyDiscount(context: AgentToolContext, input: { id: string; discountPercent: number; reason: string }): Promise<AgentOpportunity | null>;
}

export interface AgentParties {
  get(scope: CrmScope, id: string): Promise<(Pick<Party, 'id' | 'roles'> & Partial<Pick<Party, 'name'>>) | null>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const MAX_NOTES = 5000;

/** Valor com desconto: `valor − valor × pontos-base`, arredondado só pelo `money.ts` (NBR 5891, empate → par). */
export function discountedCents(valueCents: number, discountPercent: number): number {
  const bp = Math.round(discountPercent * 100);
  return valueCents - applyBp(valueCents, bp);
}

/** O funil não gera orçamento por aqui: a porta de vendas nunca é usada pelo desconto. */
const NO_QUOTES: CrmQuoteGateway = {
  createQuote: async () => { throw new Error('AGENT_TOOL_QUOTE_UNSUPPORTED'); },
  getDocument: async () => null,
  wonSale: async () => null,
};

/** Dono das oportunidades de uma página de operações, numa consulta só (F1-FIX19 item 1). */
export type AgentOpportunityBatch = (scope: CrmScope, ids: readonly string[]) => Promise<AgentOpportunity[]>;

export function crmAgentOpportunities<Tx>(store: CrmStore<Tx>, lookups: CrmLookups, sink: () => AuditSink | undefined, batch?: AgentOpportunityBatch): AgentOpportunities {
  const service = new CrmService<Tx>({ store, lookups, quotes: NO_QUOTES });
  const get = async (scope: CrmScope, id: string) => (UUID.test(id) ? store.repository.getOpportunity(scope, id) : null);
  return {
    get,
    async getMany(scope, ids) {
      const unique = [...new Set(ids)].filter((id) => UUID.test(id));
      if (unique.length === 0) return [];
      if (batch) return batch(scope, unique);
      return (await Promise.all(unique.map((id) => get(scope, id)))).filter((item): item is CrmOpportunity => item !== null);
    },
    async applyDiscount(context, input) {
      const scope = { tenantId: context.tenantId, companyId: context.companyId };
      const current = await get(scope, input.id);
      if (!current) return null;
      // Sem pessoa logada: o evento vai como ator "agent" (o agente da execução), na empresa da execução.
      const agentRequest = { id: context.requestId, ip: undefined, authenticated: false } as unknown as FastifyRequest;
      const crmContext: CrmContext = {
        scope,
        actorId: context.agentId,
        audit: async (event, transaction) => {
          const target = sink();
          if (!target) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
          await recordAuditMaybeInForeignTransaction(target, agentRequest, { ...event, actorKind: 'agent', actorId: context.agentId, scope }, transaction);
        },
        // O dono já foi decidido pelo serviço de ferramentas (ao pedir e ao aprovar/executar, F1-FIX17/18)
        // com `recordAccessTarget`; aqui não há perfil de pessoa para repetir a decisão.
        authorize: () => undefined,
      };
      const note = `Desconto de ${input.discountPercent}% aprovado (agente): ${input.reason}`;
      const notes = [current.notes, note].filter(Boolean).join('\n').slice(-MAX_NOTES);
      return service.updateOpportunity(crmContext, current.id, { valueCents: discountedCents(current.valueCents, input.discountPercent), notes });
    },
  };
}

/**
 * F2-I2 (F1-FIX19 item 1): a lista de operações lê o dono de TODAS as oportunidades da página numa
 * consulta só (RLS da empresa; apagada fica de fora), nunca uma por operação.
 */
export class PostgresAgentOpportunityBatch {
  constructor(private readonly database: DatabaseService) {}

  async read(scope: CrmScope, ids: readonly string[]): Promise<AgentOpportunity[]> {
    const valid = [...new Set(ids)].filter((id) => UUID.test(id));
    if (valid.length === 0) return [];
    return this.database.withTenantScope(scope, async (tx) => tx
      .select({ id: crmOpportunities.id, ownerId: crmOpportunities.ownerId })
      .from(crmOpportunities)
      .where(and(
        eq(crmOpportunities.tenantId, scope.tenantId),
        eq(crmOpportunities.companyId, scope.companyId),
        inArray(crmOpportunities.id, valid),
        isNull(crmOpportunities.deletedAt),
      )));
  }
}

export function postgresAgentOpportunities(database: DatabaseService, sink: () => AuditSink | undefined): AgentOpportunities {
  const batch = new PostgresAgentOpportunityBatch(database);
  return crmAgentOpportunities(drizzleCrmStore(database), postgresCrmLookups(database), sink, (scope, ids) => batch.read(scope, ids));
}

export function postgresAgentParties(database: DatabaseService): AgentParties {
  const parties = new DrizzlePartiesRepository(database);
  return { get: async (scope, id) => (UUID.test(id) ? parties.get(scope, id) : null) };
}
