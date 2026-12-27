import { decideAccess } from '../access-control/access-policy.js';
import { DrizzleCatalogRepository } from '../catalog/catalog.repository.js';
import { DrizzleCrmRepository } from '../crm/crm.repository.js';
import { formerOwnersOf } from '../omnichannel/number-changed.js';
import { DrizzlePartiesRepository } from '../parties/parties.repository.js';
import { DrizzleContractsRepository } from '../recurring-contracts/contracts.repository.js';
import { decidePartyView, partyDocumentSearchPolicy, partyListScope } from '../routes/parties/party-access.js';
import { salesListScope } from '../sales/sales-access.js';
import { internationalNumber } from './channel-customer.js';

import type { AccessResource, EffectiveAccess } from '../access-control/access.types.js';
import type { CatalogListQuery, CatalogListResult } from '../catalog/catalog.types.js';
import type { CrmOpportunityPage, CrmOpportunityQuery } from '../crm/crm.types.js';
import type { DatabaseService } from '../database/index.js';
import type { Party, PartyListQuery, PartyListResult } from '../parties/parties.types.js';
import type { ContractQuery } from '../recurring-contracts/contracts.repository.js';
import type { RecurringContractSummary } from '../recurring-contracts/contracts.types.js';

/**
 * F2-I2: leitura de contexto comercial (clientes, produtos, oportunidades e contratos) no domínio
 * NOVO — `parties`, `catalog_items`, `crm_opportunities`, `sales_contracts` — para quem antes lia
 * `workspace_records` (contacts, products, deals, contracts): a caixa de entrada (análise da
 * conversa) e o contexto da Sofia. Só leitura; o perfil decide o que entra, com a mesma regra das
 * telas: sem `view` → nada (o leitor nem é chamado); "só os seus" → a lista sai filtrada pelo dono
 * no repositório; CPF casa na busca só para quem edita o cadastro (F2-FIX2).
 */
export type CommercialContextKind = 'customers' | 'products' | 'opportunities' | 'contracts';
type Scope = { tenantId: string; companyId: string };

export type CommercialContextReaders = {
  parties?: { list(scope: Scope, query: PartyListQuery): Promise<PartyListResult> };
  catalog?: { list(scope: Scope, query: CatalogListQuery): Promise<CatalogListResult> };
  opportunities?: { listOpportunities(scope: Scope, query: CrmOpportunityQuery): Promise<CrmOpportunityPage> };
  contracts?: { list(scope: Scope, query?: ContractQuery): Promise<RecurringContractSummary[]> };
  /** Os cadastros que já tiveram este número do canal: ele mudou de dono. */
  formerOwners?(scope: Scope, contactId: string): Promise<readonly string[]>;
};

export type CommercialContextItem = {
  kind: CommercialContextKind;
  id: string;
  label: string;
  /** Resumo sem documento (CPF/CNPJ) nem dado sensível, para contexto de IA. */
  summary: Record<string, unknown>;
};

export type CommercialContextInput = {
  scope: Scope;
  actorId: string;
  access: EffectiveAccess;
  kinds: readonly CommercialContextKind[];
  query: string;
  /** Itens por tipo. */
  limit: number;
};

type ListScope = { mode: 'all' } | { mode: 'own'; ownerId: string } | { mode: 'denied' };

/** Mesmo critério das listas das telas (`salesListScope`/`partyListScope`) para um recurso qualquer. */
function resourceListScope(actorId: string, access: EffectiveAccess, resource: AccessResource): ListScope {
  if (typeof access !== 'object' || access === null) return { mode: 'denied' };
  if (!decideAccess(actorId, access, { resource, action: 'view' }).allowed) return { mode: 'denied' };
  if (access.isOwner === true) return { mode: 'all' };
  const grants = Array.isArray(access.grants) ? access.grants.filter((grant) => grant.resource === resource && grant.actions.includes('view')) : [];
  return grants.some((grant) => grant.ownOnly !== true) ? { mode: 'all' } : { mode: 'own', ownerId: actorId };
}

function wellFormed(access: EffectiveAccess): boolean {
  return typeof access === 'object' && access !== null && Array.isArray(access.grants);
}

export async function searchCommercialContext(readers: CommercialContextReaders, input: CommercialContextInput): Promise<CommercialContextItem[]> {
  const { scope, actorId, access, query } = input;
  if (!wellFormed(access) || !scope.companyId) return [];
  const limit = Math.max(1, Math.min(input.limit, 20));
  const search = query.trim().slice(0, 200);
  const items: CommercialContextItem[] = [];
  for (const kind of input.kinds) {
    try {
      items.push(...await readKind(readers, kind, { scope, actorId, access, search, limit }));
    } catch {
      // Um leitor fora do ar não derruba o contexto dos outros (como o leitor antigo).
      continue;
    }
  }
  return items;
}

/** SEG-13: o número que mudou de dono pode ainda estar na ficha de quem o tinha, mas não é mais dele. */
async function phonesOf(readers: CommercialContextReaders, scope: Scope, party: Pick<Party, 'id' | 'phone' | 'mobile'>): Promise<{ current: string[]; former: string[] }> {
  const current: string[] = [];
  const former: string[] = [];
  for (const phone of [party.phone, party.mobile]) {
    if (!phone) continue;
    const number = internationalNumber(phone);
    const owners = number && readers.formerOwners ? await readers.formerOwners(scope, number) : [];
    (owners.some((id) => id.toLowerCase() === party.id.toLowerCase()) ? former : current).push(phone);
  }
  return { current, former };
}

/** A pergunta foi pelo número: oito dígitos no fim, com ou sem código do país. */
function isSearchFor(search: string, phone: string): boolean {
  const digits = search.replace(/\D/gu, '');
  return !/\p{L}/u.test(search) && digits.length >= 4 && phone.replace(/\D/gu, '').includes(digits.slice(-8));
}

type KindInput = { scope: Scope; actorId: string; access: EffectiveAccess; search: string; limit: number };

async function readKind(readers: CommercialContextReaders, kind: CommercialContextKind, input: KindInput): Promise<CommercialContextItem[]> {
  const { scope, actorId, access, search, limit } = input;
  if (kind === 'customers') {
    if (!readers.parties) return [];
    const listScope = partyListScope(actorId, access, 'customer');
    if (listScope.mode === 'denied') return [];
    const result = await readers.parties.list(scope, {
      roles: ['customer'], active: true,
      ...(search ? { search } : {}),
      ...(listScope.mode === 'own' ? { ownerId: listScope.ownerId } : {}),
      documentSearch: partyDocumentSearchPolicy(actorId, access),
      page: 1, pageSize: limit,
    });
    const visible = result.items.filter((party) => party.roles.includes('customer') && !party.anonymizedAt && decidePartyView(actorId, access, party).allowed).slice(0, limit);
    const items: CommercialContextItem[] = [];
    for (const party of visible) {
      const { current, former } = await phonesOf(readers, scope, party);
      if (former.some((phone) => isSearchFor(search, phone))) continue;
      items.push({
        kind, id: party.id, label: party.tradeName ?? party.name,
        summary: dropUndefined({ name: party.name, tradeName: party.tradeName, email: party.email, phone: former.length > 0 ? current[0] : party.phone ?? party.mobile, tags: party.tags, creditStatus: party.creditStatus }),
      });
    }
    return items;
  }
  if (kind === 'opportunities') {
    if (!readers.opportunities) return [];
    const listScope = salesListScope(actorId, access);
    if (listScope.mode === 'denied') return [];
    const page = await readers.opportunities.listOpportunities(scope, {
      ...(search ? { search } : {}),
      ...(listScope.mode === 'own' ? { ownerIds: [listScope.ownerId] } : {}),
      page: 1, pageSize: limit,
    });
    return page.items
      .filter((opportunity) => decideAccess(actorId, access, { resource: 'sales', action: 'view', record: { ownerId: opportunity.ownerId } }).allowed)
      .slice(0, limit)
      .map((opportunity) => ({
        kind, id: opportunity.id, label: opportunity.title,
        summary: dropUndefined({ title: opportunity.title, status: opportunity.status, valueCents: opportunity.valueCents, contactName: opportunity.contactName, expectedCloseDate: opportunity.expectedCloseDate }),
      }));
  }
  if (kind === 'products') {
    if (!readers.catalog) return [];
    const listScope = resourceListScope(actorId, access, 'products');
    if (listScope.mode === 'denied') return [];
    const result = await readers.catalog.list(scope, {
      active: true,
      ...(search ? { search } : {}),
      ...(listScope.mode === 'own' ? { ownerId: listScope.ownerId } : {}),
      page: 1, pageSize: limit,
    });
    return result.items
      .filter((item) => decideAccess(actorId, access, { resource: 'products', action: 'view', record: { ownerId: item.ownerId } }).allowed)
      .slice(0, limit)
      .map((item) => ({
        kind, id: item.id, label: item.name,
        summary: dropUndefined({ name: item.name, type: item.type, sku: item.sku, unit: item.unit, salePriceCents: item.salePriceCents, description: item.description }),
      }));
  }
  // contracts
  if (!readers.contracts) return [];
  const listScope = resourceListScope(actorId, access, 'contracts');
  if (listScope.mode === 'denied') return [];
  const contracts = await readers.contracts.list(scope, {
    ...(search ? { q: search } : {}),
    ...(listScope.mode === 'own' ? { ownerIds: [listScope.ownerId] } : {}),
  });
  return contracts
    .filter((contract) => decideAccess(actorId, access, { resource: 'contracts', action: 'view', record: { ownerId: contract.ownerId } }).allowed)
    .slice(0, limit)
    .map((contract) => ({
      kind, id: contract.id, label: `Contrato nº ${contract.number}`,
      summary: dropUndefined({ number: contract.number, status: contract.status, frequency: contract.billing?.frequency, nextBillingDate: contract.nextBillingDate }),
    }));
}

function dropUndefined(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));
}

/** Leitores Postgres (RLS por empresa) sobre os repositórios Drizzle do domínio novo. */
export function postgresCommercialContextReaders(database: DatabaseService): CommercialContextReaders {
  return {
    parties: new DrizzlePartiesRepository(database),
    catalog: new DrizzleCatalogRepository(database),
    opportunities: new DrizzleCrmRepository(database),
    contracts: new DrizzleContractsRepository(database),
    formerOwners: (scope, contactId) => formerOwnersOf(database, scope, contactId),
  };
}
