import { createManyCatalogItems, postgresCatalogLookup, repositoryCatalogLookup } from '../catalog/catalog.bulk.js';
import { DrizzleCatalogRepository } from '../catalog/catalog.repository.js';
import { createManyParties, documentKey, postgresPartyLookup, repositoryPartyLookup } from '../parties/parties.bulk.js';
import { DrizzlePartiesRepository } from '../parties/parties.repository.js';
import { FiscalReferenceService, PostgresFiscalReferenceRepository } from '../fiscal-reference/index.js';
import { DrizzleImportRepository, InMemoryImportRepository } from './import.repository.js';

import type { CatalogBulkLookup } from '../catalog/catalog.bulk.js';
import type { CatalogFiscalInput, CatalogItemInput, CatalogItemPatch, CatalogRepository } from '../catalog/catalog.types.js';
import type { InMemoryCatalogRepository, InMemoryCatalogTransaction } from '../catalog/in-memory-catalog.repository.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { PartyBulkLookup } from '../parties/parties.bulk.js';
import type { InMemoryPartiesRepository } from '../parties/in-memory-parties.repository.js';
import type { PartiesRepository, PartyDocument, PartyInput, PartyPatch, PartyRole } from '../parties/parties.types.js';
import type { ImportRepository, ImportScope } from './import.types.js';
import type { ImportBackendWriters, ImportFiscalChecker, ImportTargetWriter } from './targets/target.js';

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

export function postgresImportBackend(database: DatabaseService): ImportBackend<DatabaseTransaction> {
  const same = (tx: DatabaseTransaction) => tx;
  return {
    repository: new DrizzleImportRepository(database),
    writers: {
      parties: partiesImportWriter(new DrizzlePartiesRepository(database), postgresPartyLookup(database), same),
      catalog: catalogImportWriter(new DrizzleCatalogRepository(database), postgresCatalogLookup(database), same),
    },
    fiscal: new FiscalReferenceService({ repository: new PostgresFiscalReferenceRepository(database) }),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx,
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
}): InMemoryImportBackend {
  const repository = options.repository ?? new InMemoryImportRepository();
  return {
    repository,
    ...(options.fiscal ? { fiscal: options.fiscal } : {}),
    writers: {
      parties: partiesImportWriter<InMemoryImportTransaction, unknown>(options.parties, repositoryPartyLookup(options.parties), () => ({})),
      catalog: catalogImportWriter<InMemoryImportTransaction, InMemoryCatalogTransaction>(options.catalog, repositoryCatalogLookup(options.catalog), (tx) => tx.catalog),
    },
    transaction: (_scope, work) => repository.transaction(() => options.parties.transaction(() => options.catalog.transaction((catalog) => work({ catalog })))),
    auditTransaction: () => undefined,
  };
}

export { documentKey };
