/**
 * F4-M4: portas de dados da DC-e (declaração, pessoas, estabelecimento, nome do município) e as implementações
 * Postgres (dz23_app no escopo da empresa, RLS) e em memória (testes). Tudo roda na transação de quem chama
 * (`withTenantScope`); o leitor de origem usa a MESMA transação da emissão (D4).
 *
 * - `fiscal_content_declarations` e `fiscal_content_declaration_items` (migração 20261210000625): RLS por empresa, FK
 *   composta para estabelecimento e pessoas, gatilho que trava a declaração depois que existe documento fiscal dela.
 * - Pessoas: leitura de `parties`/`party_addresses` (um endereço ativo: principal → cobrança → entrega, FIX-O19/R-F4-41,
 *   `party-address-order.ts`). Excluída ou anonimizada = não achada.
 */

import { sql } from 'drizzle-orm';

import { PostgresEstablishmentRepository } from '../../establishments/establishment.repository.js';
import { partyAddressFiscalRank } from '../party-address-order.js';

import type { ReachableParty } from '../../parties/party-reach.js';
import type { PartyRole } from '../../parties/parties.types.js';
import type { SQL } from 'drizzle-orm';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { DceDeclaration, DceDeclarationInput, DceItem } from './dce.types.js';

export interface DceScope {
  tenantId: string;
  companyId: string;
}

/** Pessoa do cadastro, como o DC-e precisa dela. */
export interface DceStoredParty extends ReachableParty {
  id: string;
  kind: 'pf' | 'pj' | 'estrangeiro';
  name: string;
  documentKind: 'cpf' | 'cnpj' | null;
  documentValue: string | null;
  taxpayer: 'contribuinte' | 'isento' | 'nao_contribuinte';
  phone: string | null;
  email: string | null;
  address: {
    street: string | null; number: string | null; complement: string | null; district: string | null; city: string | null; cityIbge: string | null;
    state: string | null; postalCode: string | null; country: string;
  } | null;
}

export interface DceStoredEstablishment {
  id: string;
  cnpj: string;
  name: string;
  /** IE do estabelecimento ("ISENTO" ou null = sem inscrição). */
  stateRegistration: string | null;
  cityIbge: string | null;
  uf: string | null;
  street: string | null;
  number: string | null;
  district: string | null;
  postalCode: string | null;
  complement: string | null;
  active: boolean;
}

export interface DceListQuery {
  establishmentId?: string;
  recipientPartyId?: string;
  limit?: number;
  offset?: number;
}

export interface DceDeclarationRepository<Tx> {
  insert(tx: Tx, scope: DceScope, declaration: DceDeclaration): Promise<void>;
  /** Troca o conteúdo (cabeçalho e itens). `null` = não existe nesta empresa. Declaração com documento é recusada pelo banco. */
  replace(tx: Tx, scope: DceScope, id: string, input: DceDeclarationInput, totalCents: number, actorId: string, at: string): Promise<DceDeclaration | null>;
  find(tx: Tx, scope: DceScope, id: string, ownerId?: string): Promise<DceDeclaration | null>;
  list(tx: Tx, scope: DceScope, query: DceListQuery, ownerId?: string): Promise<{ rows: DceDeclaration[]; total: number }>;
  /** Existe documento fiscal (qualquer tentativa) com esta declaração como origem? */
  isLocked(tx: Tx, scope: DceScope, id: string): Promise<boolean>;
}

export interface DcePartyReader<Tx> {
  find(tx: Tx, scope: DceScope, partyId: string): Promise<DceStoredParty | null>;
}

export interface DceEstablishmentReader<Tx> {
  find(tx: Tx, scope: DceScope, establishmentId: string): Promise<DceStoredEstablishment | null>;
}

/**
 * Nome do município pelo código IBGE (tabela oficial); `null` = desconhecido. FIX-O18: com `tx` (o leitor de origem, dentro da
 * transação da emissão), a leitura usa a MESMA transação — nenhuma conexão a mais do pool com ela aberta (M-1 do FIX-O17).
 */
export interface DceMunicipalityNames {
  nameOf(scope: DceScope, cityIbge: string, factDate: string, tx?: unknown): Promise<string | null>;
}

export interface DceBackend<Tx = unknown> {
  readonly declarations: DceDeclarationRepository<Tx>;
  readonly parties: DcePartyReader<Tx>;
  readonly establishments: DceEstablishmentReader<Tx>;
  readonly municipalities: DceMunicipalityNames;
  transaction<T>(scope: DceScope, work: (tx: Tx) => Promise<T>): Promise<T>;
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type Executor = { execute(query: SQL): Promise<{ rows: unknown[] }> };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const isoOf = (value: unknown) => (value instanceof Date ? value : new Date(String(value))).toISOString();

type HeaderRow = {
  id: string; establishment_id: string; emitter_role: string; sender_party_id: string | null; recipient_party_id: string; fact_date: string;
  transport_mode: string; carrier_cnpj: string | null; additional_info: string | null; marketplace_site: string | null; total_cents: string | number;
  created_by: string; created_at: unknown; updated_at: unknown;
};
type ItemRow = { declaration_id: string; item_number: number; description: string; ncm: string | null; quantity_dec: string; unit_value_cents: string | number; additional_info: string | null };

const HEADER = sql`SELECT id::text AS id, establishment_id::text AS establishment_id, emitter_role, sender_party_id::text AS sender_party_id,
  recipient_party_id::text AS recipient_party_id, fact_date::text AS fact_date, transport_mode, carrier_cnpj, additional_info, marketplace_site,
  total_cents::text AS total_cents, created_by, created_at, updated_at FROM public.fiscal_content_declarations`;

function declarationOf(header: HeaderRow, items: ItemRow[]): DceDeclaration {
  return {
    id: header.id,
    establishmentId: header.establishment_id,
    emitterRole: header.emitter_role as DceDeclaration['emitterRole'],
    senderPartyId: header.sender_party_id,
    recipientPartyId: header.recipient_party_id,
    factDate: header.fact_date,
    items: items.filter((item) => item.declaration_id === header.id).sort((a, b) => a.item_number - b.item_number).map((item) => ({
      description: item.description, ncm: item.ncm, quantityDec: item.quantity_dec, unitValueCents: Number(item.unit_value_cents), additionalInfo: item.additional_info,
    })),
    transport: { mode: header.transport_mode as DceDeclaration['transport']['mode'], carrierCnpj: header.carrier_cnpj },
    additionalInfo: header.additional_info,
    marketplaceSite: header.marketplace_site,
    totalCents: Number(header.total_cents),
    createdBy: header.created_by,
    createdAt: isoOf(header.created_at),
    updatedAt: isoOf(header.updated_at),
  };
}

async function insertItems(executor: Executor, scope: DceScope, declarationId: string, items: readonly DceItem[], valueOf: (item: DceItem) => number): Promise<void> {
  for (const [index, item] of items.entries()) {
    await executor.execute(sql`INSERT INTO public.fiscal_content_declaration_items (tenant_id, company_id, declaration_id, item_number, description, ncm,
        quantity_dec, unit_value_cents, line_value_cents, additional_info)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${declarationId}::uuid, ${index + 1}, ${item.description}, ${item.ncm}, ${item.quantityDec}::numeric,
        ${item.unitValueCents}, ${valueOf(item)}, ${item.additionalInfo})`);
  }
}

export class PostgresDceDeclarationRepository implements DceDeclarationRepository<DatabaseTransaction> {
  constructor(private readonly valueOf: (item: DceItem) => number) {}

  async insert(tx: DatabaseTransaction, scope: DceScope, declaration: DceDeclaration): Promise<void> {
    const executor = tx as unknown as Executor;
    await executor.execute(sql`INSERT INTO public.fiscal_content_declarations (id, tenant_id, company_id, establishment_id, emitter_role, sender_party_id,
        recipient_party_id, fact_date, transport_mode, carrier_cnpj, additional_info, marketplace_site, total_cents, item_count, created_by, updated_by)
      VALUES (${declaration.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${declaration.establishmentId}::uuid, ${declaration.emitterRole},
        ${declaration.senderPartyId}::uuid, ${declaration.recipientPartyId}::uuid, ${declaration.factDate}::date, ${declaration.transport.mode},
        ${declaration.transport.carrierCnpj}, ${declaration.additionalInfo}, ${declaration.marketplaceSite}, ${declaration.totalCents},
        ${declaration.items.length}, ${declaration.createdBy}, ${declaration.createdBy})`);
    await insertItems(executor, scope, declaration.id, declaration.items, this.valueOf);
  }

  async replace(tx: DatabaseTransaction, scope: DceScope, id: string, input: DceDeclarationInput, totalCents: number, actorId: string): Promise<DceDeclaration | null> {
    if (!UUID.test(id)) return null;
    const executor = tx as unknown as Executor;
    const updated = await executor.execute(sql`UPDATE public.fiscal_content_declarations SET establishment_id = ${input.establishmentId}::uuid,
        emitter_role = ${input.emitterRole}, sender_party_id = ${input.senderPartyId}::uuid, recipient_party_id = ${input.recipientPartyId}::uuid,
        fact_date = ${input.factDate}::date, transport_mode = ${input.transport.mode}, carrier_cnpj = ${input.transport.carrierCnpj},
        additional_info = ${input.additionalInfo}, marketplace_site = ${input.marketplaceSite}, total_cents = ${totalCents},
        item_count = ${input.items.length}, updated_by = ${actorId}
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid RETURNING id::text AS id`);
    if (updated.rows.length === 0) return null;
    await executor.execute(sql`DELETE FROM public.fiscal_content_declaration_items
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND declaration_id = ${id}::uuid`);
    await insertItems(executor, scope, id, input.items, this.valueOf);
    return this.find(tx, scope, id);
  }

  async find(tx: DatabaseTransaction, scope: DceScope, id: string, ownerId?: string): Promise<DceDeclaration | null> {
    if (typeof id !== 'string' || !UUID.test(id)) return null;
    const executor = tx as unknown as Executor;
    const owner = ownerId === undefined ? sql`` : sql` AND created_by = ${ownerId}`;
    const header = (await executor.execute(sql`${HEADER} WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid${owner}`)).rows[0] as HeaderRow | undefined;
    if (!header) return null;
    const items = (await executor.execute(sql`SELECT declaration_id::text AS declaration_id, item_number, description, ncm, quantity_dec::text AS quantity_dec,
        unit_value_cents::text AS unit_value_cents, additional_info FROM public.fiscal_content_declaration_items
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND declaration_id = ${id}::uuid ORDER BY item_number`)).rows as ItemRow[];
    return declarationOf(header, items);
  }

  async list(tx: DatabaseTransaction, scope: DceScope, query: DceListQuery, ownerId?: string): Promise<{ rows: DceDeclaration[]; total: number }> {
    const executor = tx as unknown as Executor;
    const where = sql`tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
      ${query.establishmentId ? sql` AND establishment_id = ${query.establishmentId}::uuid` : sql``}
      ${query.recipientPartyId ? sql` AND recipient_party_id = ${query.recipientPartyId}::uuid` : sql``}
      ${ownerId === undefined ? sql`` : sql` AND created_by = ${ownerId}`}`;
    const limit = Math.min(Math.max(query.limit ?? 25, 1), 100);
    const offset = Math.max(query.offset ?? 0, 0);
    const total = Number(((await executor.execute(sql`SELECT count(*)::text AS n FROM public.fiscal_content_declarations WHERE ${where}`)).rows[0] as { n: string }).n);
    const headers = (await executor.execute(sql`${HEADER} WHERE ${where} ORDER BY created_at DESC, id LIMIT ${limit} OFFSET ${offset}`)).rows as HeaderRow[];
    if (headers.length === 0) return { rows: [], total };
    const ids = headers.map((header) => header.id);
    const items = (await executor.execute(sql`SELECT declaration_id::text AS declaration_id, item_number, description, ncm, quantity_dec::text AS quantity_dec,
        unit_value_cents::text AS unit_value_cents, additional_info FROM public.fiscal_content_declaration_items
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND declaration_id IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)}) ORDER BY declaration_id, item_number`)).rows as ItemRow[];
    return { rows: headers.map((header) => declarationOf(header, items)), total };
  }

  async isLocked(tx: DatabaseTransaction, scope: DceScope, id: string): Promise<boolean> {
    if (!UUID.test(id)) return false;
    const result = await (tx as unknown as Executor).execute(sql`SELECT 1 AS locked FROM public.fiscal_documents
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND origin_kind = 'declaracao_conteudo' AND origin_id = ${id} LIMIT 1`);
    return result.rows.length > 0;
  }
}

export class PostgresDcePartyReader implements DcePartyReader<DatabaseTransaction> {
  async find(tx: DatabaseTransaction, scope: DceScope, partyId: string): Promise<DceStoredParty | null> {
    if (typeof partyId !== 'string' || !UUID.test(partyId)) return null;
    const executor = tx as unknown as Executor;
    const party = (await executor.execute(sql`SELECT id::text AS id, kind, name, document_kind, document_value, taxpayer_indicator, phone, mobile, email, owner_id, roles
      FROM public.parties WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${partyId}::uuid
        AND deleted_at IS NULL AND anonymized_at IS NULL`)).rows[0] as
      { id: string; kind: DceStoredParty['kind']; name: string; document_kind: DceStoredParty['documentKind']; document_value: string | null;
        taxpayer_indicator: DceStoredParty['taxpayer']; phone: string | null; mobile: string | null; email: string | null; owner_id: string; roles: PartyRole[] } | undefined;
    if (!party) return null;
    const address = (await executor.execute(sql`SELECT street, number, complement, district, city, city_ibge, state, postal_code, country
      FROM public.party_addresses WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND party_id = ${partyId}::uuid AND deleted_at IS NULL
      ORDER BY ${partyAddressFiscalRank(sql`kind`)}, "position", created_at, id LIMIT 1`)).rows[0] as
      { street: string | null; number: string | null; complement: string | null; district: string | null; city: string | null; city_ibge: string | null;
        state: string | null; postal_code: string | null; country: string } | undefined;
    return {
      id: party.id, kind: party.kind, name: party.name, documentKind: party.document_kind, documentValue: party.document_value,
      taxpayer: party.taxpayer_indicator, phone: party.phone ?? party.mobile, email: party.email, ownerId: party.owner_id, roles: party.roles,
      address: address ? {
        street: address.street, number: address.number, complement: address.complement, district: address.district, city: address.city,
        cityIbge: address.city_ibge, state: address.state, postalCode: address.postal_code, country: address.country,
      } : null,
    };
  }
}

export class PostgresDceEstablishmentReader implements DceEstablishmentReader<DatabaseTransaction> {
  private readonly establishments = new PostgresEstablishmentRepository();

  async find(tx: DatabaseTransaction, scope: DceScope, establishmentId: string): Promise<DceStoredEstablishment | null> {
    const row = await this.establishments.find(tx, scope, establishmentId);
    if (!row) return null;
    return {
      id: row.id, cnpj: row.cnpj, name: row.name, stateRegistration: row.stateRegistration, cityIbge: row.cityIbge, uf: row.uf, street: row.street,
      number: row.addressNumber, district: row.district, postalCode: row.postalCode, complement: row.complement, active: row.active,
    };
  }
}

const isExecutor = (tx: unknown): tx is Executor => typeof (tx as { execute?: unknown } | null | undefined)?.execute === 'function';

/**
 * FIX-O18: a mesma leitura de `FiscalReferenceRepository.findValid` (vigência na data do fato), na transação de quem chama. Erro do
 * banco propaga (a transação dele já abortou; nada de fingir "sem nome").
 */
async function municipalityNameIn(tx: Executor, cityIbge: string, factDate: string): Promise<string | null> {
  if (!/^\d{7}$/u.test(cityIbge) || !/^\d{4}-\d{2}-\d{2}$/u.test(factDate)) return null;
  const result = await tx.execute(sql`SELECT description FROM public.fiscal_reference_codes
    WHERE code_type = 'ibge_municipio' AND code = ${cityIbge} AND valid_from <= ${factDate}::date AND (valid_to IS NULL OR valid_to >= ${factDate}::date)
    ORDER BY valid_from DESC LIMIT 1`);
  const name = (result.rows[0] as { description?: string } | undefined)?.description?.trim();
  return name ? name : null;
}

/** Nome do município pela tabela oficial `ibge_municipio` (B1/B6); sem carga ou sem o código, `null`. */
export function fiscalReferenceMunicipalityNames(service: {
  lookup(scope: { tenantId: string }, input: { type: unknown; code: unknown; on?: unknown }): Promise<{ description: string }>;
}): DceMunicipalityNames {
  return {
    async nameOf(scope, cityIbge, factDate, tx) {
      if (isExecutor(tx)) return municipalityNameIn(tx, cityIbge, factDate);
      try {
        const found = await service.lookup({ tenantId: scope.tenantId }, { type: 'ibge_municipio', code: cityIbge, on: factDate });
        const name = found.description.trim();
        return name === '' ? null : name;
      } catch {
        return null;
      }
    },
  };
}

export function postgresDceBackend(database: DatabaseService, options: { valueOf: (item: DceItem) => number; municipalities: DceMunicipalityNames }): DceBackend<DatabaseTransaction> {
  return {
    declarations: new PostgresDceDeclarationRepository(options.valueOf),
    parties: new PostgresDcePartyReader(),
    establishments: new PostgresDceEstablishmentReader(),
    municipalities: options.municipalities,
    transaction: (scope, work) => database.withTenantScope(scope, work),
  };
}

/* ------------------------------------------------------------------------------------------------
 * Em memória (testes e app de teste sem banco)
 * ---------------------------------------------------------------------------------------------- */

/** Em memória (F4-FIX-DS-C, C-11): cada pessoa, estabelecimento e declaração guarda o inquilino e a empresa, como no banco. */
export interface InMemoryDceBackend extends DceBackend<undefined> {
  readonly memory: {
    parties: Map<string, DceStoredParty & DceScope>;
    establishments: Map<string, DceStoredEstablishment & DceScope>;
    declarations: Map<string, DceDeclaration & DceScope>;
    /** Marca a declaração como já usada por um documento fiscal (o banco faz isso pelo gatilho). */
    lock(id: string): void;
    municipalityNames: Map<string, string>;
  };
}

export function inMemoryDceBackend(): InMemoryDceBackend {
  const parties = new Map<string, DceStoredParty & DceScope>();
  const establishments = new Map<string, DceStoredEstablishment & DceScope>();
  const declarations = new Map<string, DceDeclaration & DceScope>();
  const locked = new Set<string>();
  const municipalityNames = new Map<string, string>();
  const same = (row: DceScope, scope: DceScope) => row.tenantId === scope.tenantId && row.companyId === scope.companyId;
  const strip = <T extends DceScope>({ tenantId: _tenant, companyId: _company, ...rest }: T): Omit<T, keyof DceScope> => structuredClone(rest);
  const visible = (scope: DceScope, ownerId?: string) => [...declarations.values()]
    .filter((row) => same(row, scope) && (ownerId === undefined || row.createdBy === ownerId));

  const repository: DceDeclarationRepository<undefined> = {
    async insert(_tx, scope, declaration) {
      if (declarations.has(declaration.id)) throw new Error('DCE_DECLARATION_DUPLICATE');
      declarations.set(declaration.id, { ...structuredClone(declaration), tenantId: scope.tenantId, companyId: scope.companyId });
    },
    async replace(_tx, scope, id, input, totalCents, actorId, at) {
      const current = declarations.get(id);
      if (!current || !same(current, scope)) return null;
      if (locked.has(id)) throw Object.assign(new Error('DCE_DECLARATION_LOCKED'), { code: 'DCE_DECLARATION_LOCKED' });
      const next = { ...current, ...structuredClone(input), totalCents, updatedAt: at, createdBy: current.createdBy };
      declarations.set(id, next);
      void actorId;
      return strip(next);
    },
    async find(_tx, scope, id, ownerId) {
      const found = visible(scope, ownerId).find((row) => row.id === id);
      return found ? strip(found) : null;
    },
    async list(_tx, scope, query, ownerId) {
      const rows = visible(scope, ownerId)
        .filter((row) => (!query.establishmentId || row.establishmentId === query.establishmentId) && (!query.recipientPartyId || row.recipientPartyId === query.recipientPartyId))
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id.localeCompare(b.id)));
      const offset = query.offset ?? 0;
      return { rows: rows.slice(offset, offset + (query.limit ?? 25)).map(strip), total: rows.length };
    },
    async isLocked(_tx, scope, id) {
      const current = declarations.get(id);
      return Boolean(current && same(current, scope)) && locked.has(id);
    },
  };
  return {
    declarations: repository,
    parties: { async find(_tx, scope, id) { const found = parties.get(id); return found && same(found, scope) ? strip(found) : null; } },
    establishments: { async find(_tx, scope, id) { const found = establishments.get(id); return found && same(found, scope) ? strip(found) : null; } },
    municipalities: { async nameOf(_scope, cityIbge) { return municipalityNames.get(cityIbge) ?? null; } },
    transaction: async (_scope, work) => work(undefined),
    memory: { parties, establishments, declarations, lock: (id) => { locked.add(id); }, municipalityNames },
  };
}
