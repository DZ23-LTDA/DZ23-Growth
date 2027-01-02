import { createManyCatalogItems, postgresCatalogLookup, repositoryCatalogLookup } from '../catalog/catalog.bulk.js';
import { DrizzleCatalogRepository } from '../catalog/catalog.repository.js';
import { createManyParties, documentKey, postgresPartyLookup, repositoryPartyLookup } from '../parties/parties.bulk.js';
import { DrizzlePartiesRepository } from '../parties/parties.repository.js';
import { FiscalReferenceService, PostgresFiscalReferenceRepository } from '../fiscal-reference/index.js';
import { announceImportCommit } from './import-statistics.js';
import { DrizzleImportRepository, InMemoryImportRepository } from './import.repository.js';
import { sql } from 'drizzle-orm';

import { DrizzleFinanceLedgerRepository } from '../finance/ledger/ledger.repository.js';
import { LedgerBankAccountProbe, inMemoryFinanceLedgerDeps, postgresFinanceLedgerDeps } from '../finance/ledger/ledger.service.js';
import { DrizzleFinanceSetupRepository } from '../finance/setup/setup.repository.js';
import { PostgresBankAccountLedgerProbe } from '../finance/setup/setup.service.js';
import { bankBalancesImportWriter } from './targets/bank-opening-balances.target.js';
import { financeTitlesImportWriter, plainName } from './targets/finance-titles.target.js';

import type { CatalogBulkLookup } from '../catalog/catalog.bulk.js';
import type { CatalogFiscalInput, CatalogItemInput, CatalogItemPatch, CatalogRepository } from '../catalog/catalog.types.js';
import type { InMemoryCatalogRepository, InMemoryCatalogTransaction } from '../catalog/in-memory-catalog.repository.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { PartyBulkLookup } from '../parties/parties.bulk.js';
import type { InMemoryPartiesRepository } from '../parties/in-memory-parties.repository.js';
import type { PartiesRepository, PartyDocument, PartyInput, PartyPatch, PartyRole } from '../parties/parties.types.js';
import type { ImportRepository, ImportScope, ImportTarget } from './import.types.js';
import type { ImportBackendWriters, ImportFiscalChecker, ImportTargetWriter } from './targets/target.js';
import type { FinanceLedgerRepository } from '../finance/ledger/ledger.repository.js';
import type { FinanceParty, FinancePartyReader } from '../finance/ledger/ledger.service.js';
import type { FinanceSetupRepository } from '../finance/setup/setup.repository.js';
import type { FinanceImportChargeProbe, FinanceImportPartyDirectory, PartyHit } from './targets/finance-titles.target.js';

/**
 * F2-E1: onde a importação grava. Postgres: tudo (lote, linhas, pessoas/itens e a trilha) na MESMA
 * transação `withTenantScope` de cada bloco. Memória (app de teste): as três unidades de trabalho
 * (importação, pessoas, catálogo) aninhadas — a que falhar desfaz as três.
 */
export interface ImportBackend<Tx = unknown> {
  readonly repository: ImportRepository<Tx>;
  readonly writers: ImportBackendWriters<Tx>;
  /** F2-FIX15: tabela fiscal oficial (A5). Ausente: NCM/CEST conferidos só no formato. */
  readonly fiscal?: ImportFiscalChecker;
  transaction<T>(scope: ImportScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
  /** FECHO-W7: avisa que as tabelas do destino cresceram (a estatística do banco é atualizada fora da API). */
  announceCommit?(scope: ImportScope, target: ImportTarget): Promise<void>;
}

const PARTY_ROLE_ORDER: readonly PartyRole[] = ['customer', 'supplier', 'carrier'];

/** Atualizar pelo que veio preenchido; papéis somam (cliente que já era fornecedor vira os dois). */
function partyPatch(record: Record<string, unknown>, currentRoles: readonly string[]): PartyPatch {
  const input = record as unknown as PartyInput;
  const patch: PartyPatch = {};
  const copy = ['kind', 'name', 'tradeName', 'stateRegistration', 'stateRegistrationUf', 'taxpayerIndicator', 'email', 'phone', 'mobile',
    'birthDate', 'notes', 'tags', 'addresses', 'creditLimitCents', 'paymentTermsDays'] as const;
  for (const field of copy) {
    if (input[field] !== undefined) (patch as Record<string, unknown>)[field] = input[field];
  }
  const roles = new Set<string>([...currentRoles, ...input.roles]);
  patch.roles = PARTY_ROLE_ORDER.filter((role) => roles.has(role));
  return patch;
}

export function partiesImportWriter<Tx, PTx>(
  repository: PartiesRepository<PTx>,
  lookup: PartyBulkLookup,
  pick: (tx: Tx) => PTx,
): ImportTargetWriter<Tx> {
  return {
    inUseMessage: 'Já tem venda, contrato ou oportunidade: ficou no cadastro. Inative se não quiser mais usar.',
    async findExisting(scope, keys) {
      const documents: PartyDocument[] = keys.map((key) => {
        const [kind, value] = key.split(':') as [PartyDocument['kind'], string];
        return { kind, value };
      });
      const found = await lookup.byDocuments(scope, documents);
      return new Map([...found].map(([key, match]) => [key, { id: match.id, ownerId: match.ownerId, roles: match.roles }]));
    },
    async createMany(tx, scope, records, actorId, batchId) {
      const inputs = records.map((record) => ({ ...(record as unknown as PartyInput), importBatchId: batchId }));
      const created = await createManyParties(repository, pick(tx), scope, inputs, actorId);
      return created.map((party) => party.id);
    },
    async update(tx, scope, existing, record, actorId) {
      await repository.update(pick(tx), scope, existing.id, partyPatch(record, existing.roles ?? []), actorId);
    },
    async getMany(scope, ids) {
      const found = await lookup.byIds(scope, ids);
      return new Map([...found].map(([id, match]) => [id, { id: match.id, ownerId: match.ownerId, roles: match.roles }]));
    },
    isReferenced: (scope, id, tx) => repository.isReferenced(scope, id, tx === undefined ? undefined : pick(tx)),
    remove: (tx, scope, id, actorId) => repository.softDelete(pick(tx), scope, id, actorId),
  };
}

export function catalogImportWriter<Tx, CTx>(
  repository: CatalogRepository<CTx>,
  lookup: CatalogBulkLookup,
  pick: (tx: Tx) => CTx,
): ImportTargetWriter<Tx> {
  return {
    inUseMessage: 'Já está em kit, tabela de preço, venda ou contrato: ficou no catálogo. Inative se não quiser mais usar.',
    async findExisting(scope, keys) {
      const found = await lookup.bySkus(scope, keys.map((key) => key.replace(/^sku:/u, '')));
      return new Map([...found].map(([sku, match]) => [`sku:${sku}`, { id: match.id, ownerId: match.ownerId, variant: match.variant }]));
    },
    async createMany(tx, scope, records, actorId, batchId) {
      const inputs = records.map((record) => ({ ...(record as unknown as CatalogItemInput), importBatchId: batchId }));
      const created = await createManyCatalogItems(repository, pick(tx), scope, inputs, actorId);
      return created.map((item) => item.id);
    },
    async update(tx, scope, existing, record, actorId) {
      const input = record as unknown as CatalogItemInput;
      const current = await repository.get(scope, existing.id);
      const patch: CatalogItemPatch = { name: input.name, unit: input.unit, salePriceCents: input.salePriceCents };
      if (input.costPriceCents !== undefined) patch.costPriceCents = input.costPriceCents;
      if (input.gtin !== undefined) patch.gtin = input.gtin;
      if (input.description !== undefined) patch.description = input.description;
      if (input.fiscal !== undefined) patch.fiscal = { ...(current?.fiscal ?? {}), ...input.fiscal } as CatalogFiscalInput;
      await repository.update(pick(tx), scope, existing.id, patch, actorId);
    },
    async getMany(scope, ids) {
      const found = await lookup.byIds(scope, ids);
      return new Map([...found].map(([id, match]) => [id, { id: match.id, ownerId: match.ownerId }]));
    },
    isReferenced: (scope, id, tx) => repository.isReferenced(scope, id, tx === undefined ? undefined : pick(tx)),
    remove: (tx, scope, id, actorId) => repository.softDelete(pick(tx), scope, id, actorId),
  };
}

/* ------------------------------------------------------------------------------------------------
 * F3-C7: financeiro (títulos e saldos iniciais)
 * ---------------------------------------------------------------------------------------------- */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const PARTY_CHUNK = 500;
/**
 * Mesma tabela de acentos do JS (`plainName`): comparação sem acento e sem caixa no SQL. F3-FIX6: espaço repetido
 * vira um só com a classe POSIX `[[:space:]]+` — `'\s+'` dentro do template `sql` perdia a barra (o JS cozinha
 * `\s` como `s`) e o Postgres recebia `'s+'`, trocando a letra "s" por espaço ("Silva Santos" nunca casava).
 */
const ACCENTED = 'ÁÀÂÃÄáàâãäÉÈÊËéèêëÍÌÎÏíìîïÓÒÔÕÖóòôõöÚÙÛÜúùûüÇçÑñ';
const PLAIN = 'AAAAAaaaaaEEEEeeeeIIIIiiiiOOOOOoooooUUUUuuuuCcNn';

type PartyRow = { id: string; name: string; trade_name: string | null; kind: PartyHit['kind']; document_value: string | null; owner_id: string; roles: PartyRole[] };

/** Pessoas da empresa pelo documento ou pelo nome/nome fantasia (RLS da empresa na transação de leitura). */
export function postgresFinanceImportParties(database: DatabaseService): FinanceImportPartyDirectory {
  return {
    async lookup(scope, query) {
      const hits = new Map<string, PartyHit>();
      const documents = [...new Set(query.documents)];
      const names = [...new Set(query.names.map(plainName))];
      const normalized = (column: string) => sql`pg_catalog.lower(pg_catalog.regexp_replace(pg_catalog.btrim(pg_catalog.translate(${sql.raw(column)}, ${ACCENTED}, ${PLAIN})), '[[:space:]]+', ' ', 'g'))`;
      for (let start = 0; start < Math.max(documents.length, names.length); start += PARTY_CHUNK) {
        const documentList = documents.slice(start, start + PARTY_CHUNK);
        const nameList = names.slice(start, start + PARTY_CHUNK);
        const byDocument = documentList.length > 0 ? sql`document_value IN (${sql.join(documentList.map((value) => sql`${value}`), sql`, `)})` : sql`false`;
        const byName = nameList.length > 0
          ? sql`(${normalized('name')} IN (${sql.join(nameList.map((value) => sql`${value}`), sql`, `)}) OR ${normalized('trade_name')} IN (${sql.join(nameList.map((value) => sql`${value}`), sql`, `)}))`
          : sql`false`;
        const result = await database.withTenantScope(scope, (tx) => tx.execute(sql`
          SELECT id::text AS id, name, trade_name, kind, document_value, owner_id, roles
            FROM public.parties
           WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND deleted_at IS NULL AND (${byDocument} OR ${byName})
        `));
        for (const row of result.rows as PartyRow[]) {
          hits.set(row.id, { id: row.id, name: row.name, tradeName: row.trade_name, kind: row.kind, documentValue: row.document_value, ownerId: row.owner_id, roles: row.roles });
        }
      }
      return [...hits.values()];
    },
  };
}

/** Cobrança viva (E1: `criando`/`ativa`) numa das parcelas. Sem a tabela (antes da 000600): nenhuma. */
export const postgresFinanceImportCharges: FinanceImportChargeProbe<DatabaseTransaction> = {
  async hasOpenCharges(tx, scope, installmentIds) {
    const ids = installmentIds.filter((id) => UUID_PATTERN.test(id));
    if (ids.length === 0) return false;
    const table = await tx.execute(sql`SELECT pg_catalog.to_regclass('public.fin_charges') IS NOT NULL AS present`);
    if (!(table.rows[0] as { present?: boolean } | undefined)?.present) return false;
    const result = await tx.execute(sql`
      SELECT 1 FROM public.fin_charges
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND status IN ('criando', 'ativa')
         AND installment_id IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})
       LIMIT 1
    `);
    return result.rows.length > 0;
  },
};

function postgresFinanceImportWriters(database: DatabaseService): Pick<ImportBackendWriters<DatabaseTransaction>, 'financeTitles' | 'bankBalances'> {
  const read = <T>(scope: ImportScope, work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work);
  const same = (tx: DatabaseTransaction) => tx;
  const setup = new DrizzleFinanceSetupRepository();
  return {
    financeTitles: financeTitlesImportWriter<DatabaseTransaction, DatabaseTransaction>({
      read, pick: same, ledger: new DrizzleFinanceLedgerRepository(), setup,
      serviceDeps: (audit) => postgresFinanceLedgerDeps({ audit }),
      parties: postgresFinanceImportParties(database), charges: postgresFinanceImportCharges,
    }),
    bankBalances: bankBalancesImportWriter<DatabaseTransaction, DatabaseTransaction>({ read, pick: same, setup, probe: new PostgresBankAccountLedgerProbe() }),
  };
}

/** Pessoas em memória (app de teste) pelo repositório de pessoas da F2. */
export function repositoryFinanceImportParties(repository: InMemoryPartiesRepository): FinanceImportPartyDirectory & FinancePartyReader<unknown> {
  async function all(scope: ImportScope) {
    const items = [];
    for (let page = 1; ; page += 1) {
      const result = await repository.list(scope, { page, pageSize: 100 });
      items.push(...result.items);
      if (result.items.length === 0 || items.length >= result.total) return items;
    }
  }
  return {
    async lookup(scope, query) {
      const documents = new Set(query.documents);
      const names = new Set(query.names.map(plainName));
      return (await all(scope))
        .filter((party) => (party.document && documents.has(party.document.value)) || names.has(plainName(party.name)) || (party.tradeName !== undefined && names.has(plainName(party.tradeName))))
        .map((party) => ({ id: party.id, name: party.name, tradeName: party.tradeName ?? null, kind: party.kind, documentValue: party.document?.value ?? null, ownerId: party.ownerId, roles: party.roles }));
    },
    async find(_tx, scope, partyId): Promise<FinanceParty | null> {
      const party = await repository.get(scope, partyId);
      return party ? { id: party.id.toLowerCase(), kind: party.kind, documentKind: party.document?.kind ?? null, ownerId: party.ownerId, roles: party.roles } : null;
    },
  };
}

export function postgresImportBackend(database: DatabaseService): ImportBackend<DatabaseTransaction> {
  const same = (tx: DatabaseTransaction) => tx;
  return {
    repository: new DrizzleImportRepository(database),
    writers: {
      parties: partiesImportWriter(new DrizzlePartiesRepository(database), postgresPartyLookup(database), same),
      catalog: catalogImportWriter(new DrizzleCatalogRepository(database), postgresCatalogLookup(database), same),
      ...postgresFinanceImportWriters(database),
    },
    fiscal: new FiscalReferenceService({ repository: new PostgresFiscalReferenceRepository(database) }),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx,
    announceCommit: (scope, target) => announceImportCommit(database, scope, target),
  };
}

export type InMemoryImportTransaction = { catalog: InMemoryCatalogTransaction };

export type InMemoryImportBackend = ImportBackend<InMemoryImportTransaction> & { readonly repository: InMemoryImportRepository };

export function inMemoryImportBackend(options: {
  parties: InMemoryPartiesRepository;
  catalog: InMemoryCatalogRepository;
  repository?: InMemoryImportRepository;
  /** F2-FIX15: sem ela, NCM/CEST só no formato (app de teste sem tabela fiscal). */
  fiscal?: ImportFiscalChecker;
  /** F3-C7: sem ele, os destinos do financeiro respondem 503 IMPORT_TARGET_UNAVAILABLE. */
  finance?: { ledger: FinanceLedgerRepository<unknown>; setup: FinanceSetupRepository<unknown>; now?: () => Date };
}): InMemoryImportBackend {
  const repository = options.repository ?? new InMemoryImportRepository();
  const finance = options.finance;
  const financeWriters: Pick<ImportBackendWriters<InMemoryImportTransaction>, 'financeTitles' | 'bankBalances'> = {};
  if (finance) {
    const parties = repositoryFinanceImportParties(options.parties);
    const read = <T>(_scope: ImportScope, work: (tx: unknown) => Promise<T>) => work(null);
    const pick = () => null;
    financeWriters.financeTitles = financeTitlesImportWriter<InMemoryImportTransaction, unknown>({
      read, pick, ledger: finance.ledger, setup: finance.setup, parties, ...(finance.now ? { now: finance.now } : {}),
      serviceDeps: (audit) => inMemoryFinanceLedgerDeps({ ledger: finance.ledger, setup: finance.setup, parties, audit, ...(finance.now ? { now: finance.now } : {}) }),
    });
    financeWriters.bankBalances = bankBalancesImportWriter<InMemoryImportTransaction, unknown>({
      read, pick, setup: finance.setup, probe: new LedgerBankAccountProbe(finance.ledger), ...(finance.now ? { now: finance.now } : {}),
    });
  }
  return {
    repository,
    ...(options.fiscal ? { fiscal: options.fiscal } : {}),
    writers: {
      parties: partiesImportWriter<InMemoryImportTransaction, unknown>(options.parties, repositoryPartyLookup(options.parties), () => ({})),
      catalog: catalogImportWriter<InMemoryImportTransaction, InMemoryCatalogTransaction>(options.catalog, repositoryCatalogLookup(options.catalog), (tx) => tx.catalog),
      ...financeWriters,
    },
    transaction: (_scope, work) => repository.transaction(() => options.parties.transaction(() => options.catalog.transaction((catalog) => work({ catalog })))),
    auditTransaction: () => undefined,
  };
}

export { documentKey };
