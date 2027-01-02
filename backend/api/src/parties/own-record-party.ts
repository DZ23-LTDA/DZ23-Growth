import { sql } from 'drizzle-orm';

import type { DatabaseService } from '../database/index.js';
import type { PartyReach, ReachableParty } from './party-reach.js';
import type { PartyScope } from './parties.types.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** O registro de quem pede que já tem a pessoa e que o passo seguinte continua. */
const OWN_RECORD = {
  /** Orçamento do caixa em aberto, levado à venda. */
  orcamento_do_caixa: (scope: PartyScope, actorId: string, partyId: string) => sql`
    SELECT 1 FROM public.sales_documents AS d
     WHERE d.tenant_id = ${scope.tenantId} AND d.company_id = ${scope.companyId} AND d.party_id = ${partyId}::uuid AND d.owner_id = ${actorId}
       AND d.deleted_at IS NULL AND d.kind = 'orcamento' AND d.origin = 'pdv' AND d.status IN ('rascunho', 'enviado', 'aprovado') LIMIT 1`,
  /** Orçamento ou pedido em aberto, ao buscar o preço de mais um item. */
  venda_em_aberto: (scope: PartyScope, actorId: string, partyId: string) => sql`
    SELECT 1 FROM public.sales_documents AS d
     WHERE d.tenant_id = ${scope.tenantId} AND d.company_id = ${scope.companyId} AND d.party_id = ${partyId}::uuid AND d.owner_id = ${actorId}
       AND d.deleted_at IS NULL AND d.status IN ('rascunho', 'enviado', 'aprovado', 'aberto') LIMIT 1`,
  /** Agendamento ainda sem oportunidade, levado ao funil. */
  agendamento: (scope: PartyScope, actorId: string, partyId: string) => sql`
    SELECT 1 FROM public.appointments AS a
     WHERE a.tenant_id = ${scope.tenantId} AND a.company_id = ${scope.companyId} AND a.customer_party_id = ${partyId}::uuid
       AND a.professional_member_id = ${actorId} AND a.crm_opportunity_id IS NULL LIMIT 1`,
  /** Ordem de serviço (`recordId`) que ganha um horário na agenda. */
  ordem_de_servico: (scope: PartyScope, actorId: string, partyId: string, recordId: string) => sql`
    SELECT 1 FROM public.service_orders AS o
     WHERE o.tenant_id = ${scope.tenantId} AND o.company_id = ${scope.companyId} AND o.id = ${recordId}::uuid AND o.customer_party_id = ${partyId}::uuid
       AND (o.technician_member_id = ${actorId} OR o.vendor_member_id = ${actorId}) LIMIT 1`,
} as const;

export interface OwnRecordStep {
  from: keyof typeof OWN_RECORD;
  scope: PartyScope;
  actorId: string;
  partyId: string | null | undefined;
  recordId?: string | null | undefined;
}

/**
 * O alcance de sempre mais a pessoa que já está no registro de quem pede. Só vale para o passo que continua aquele registro: escolher a
 * mesma pessoa num documento novo, sem ele, segue o alcance. Sem banco (app de teste em memória), fica o alcance de sempre.
 */
export async function reachWithOwnRecord(database: Pick<DatabaseService, 'withTenantCompanyScope'> | undefined, reach: PartyReach, step: OwnRecordStep): Promise<PartyReach> {
  const partyId = step.partyId?.trim().toLowerCase() ?? '';
  const recordId = step.recordId?.trim().toLowerCase() ?? '';
  if (!database || !UUID.test(partyId) || (step.from === 'ordem_de_servico' && !UUID.test(recordId))) return reach;
  // Quem vê todas as pessoas não precisa da consulta.
  const someoneElse: readonly ReachableParty[] = [{ id: partyId, roles: ['customer'], ownerId: '' }, { id: partyId, roles: ['supplier'], ownerId: '' }];
  if (someoneElse.every(reach)) return reach;
  const found = await database.withTenantCompanyScope(step.scope, (tx) => tx.execute(OWN_RECORD[step.from](step.scope, step.actorId, partyId, recordId)));
  return found.rows.length === 0 ? reach : (party) => party.id.toLowerCase() === partyId || reach(party);
}
