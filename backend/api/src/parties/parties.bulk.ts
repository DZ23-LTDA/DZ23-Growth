import { sql } from 'drizzle-orm';

import type { DatabaseService } from '../database/index.js';
import type { PartiesRepository, Party, PartyDocument, PartyInput, PartyRole, PartyScope } from './parties.types.js';

/**
 * F2-E1: escrita e leitura em lote de pessoas para a importação por planilha, SEM editar o serviço
 * de pessoas (B3). A gravação passa pelo repositório (B1) — mesma normalização, mesma unicidade do
 * documento (com savepoint no Postgres) e o RLS da empresa — na transação de quem chama.
 * A regra da linha (documento com dígito, IE pela UF) é da importação; a permissão é da rota.
 */
export interface PartyBulkMatch {
  id: string;
  ownerId: string;
  roles: PartyRole[];
}

/** Cria na ordem; devolve as pessoas criadas na mesma ordem (todas com `importBatchId`). */
export async function createManyParties<Tx>(
  repository: PartiesRepository<Tx>,
  tx: Tx,
  scope: PartyScope,
  inputs: readonly PartyInput[],
  actorId: string,
): Promise<Party[]> {
  const created: Party[] = [];
  for (const input of inputs) created.push(await repository.create(tx, scope, input, actorId));
  return created;
}

export const documentKey = (document: PartyDocument): string => `${document.kind}:${document.value}`;

/** Busca em lote por documento e por id (só pessoas vivas da empresa). */
export interface PartyBulkLookup {
  byDocuments(scope: PartyScope, documents: readonly PartyDocument[]): Promise<Map<string, PartyBulkMatch>>;
  byIds(scope: PartyScope, ids: readonly string[]): Promise<Map<string, PartyBulkMatch>>;
}

/** Memória: pelas leituras do próprio repositório. */
export function repositoryPartyLookup(repository: PartiesRepository<unknown>): PartyBulkLookup {
  return {
    async byDocuments(scope, documents) {
      const found = new Map<string, PartyBulkMatch>();
      for (const document of documents) {
        const party = await repository.findByDocument(scope, document);
        if (party) found.set(documentKey(document), { id: party.id, ownerId: party.ownerId, roles: party.roles });
      }
      return found;
    },
    async byIds(scope, ids) {
      const found = new Map<string, PartyBulkMatch>();
      for (const id of ids) {
        const party = await repository.get(scope, id);
        if (party) found.set(id, { id: party.id, ownerId: party.ownerId, roles: party.roles });
      }
      return found;
    },
  };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const CHUNK = 500;

type LookupRow = { id: string; owner_id: string; roles: unknown; document_kind: string | null; document_value: string | null };

function parseRoles(value: unknown): PartyRole[] {
  if (Array.isArray(value)) return value.map(String) as PartyRole[];
  if (typeof value === 'string') return value.replace(/^\{|\}$/gu, '').split(',').filter(Boolean) as PartyRole[];
  return [];
}

/** Postgres: uma consulta por bloco de 500 (RLS da empresa na transação de leitura). */
export function postgresPartyLookup(database: DatabaseService): PartyBulkLookup {
  return {
    async byDocuments(scope, documents) {
      const found = new Map<string, PartyBulkMatch>();
      const keys = [...new Set(documents.map(documentKey))];
      for (let start = 0; start < keys.length; start += CHUNK) {
        const list = sql.join(keys.slice(start, start + CHUNK).map((key) => sql`${key}`), sql`, `);
        const result = await database.withTenantScope(scope, (tx) => tx.execute(sql`
          SELECT id::text AS id, owner_id, roles, document_kind, document_value
            FROM public.parties
           WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND deleted_at IS NULL
             AND document_kind IS NOT NULL AND (document_kind || ':' || document_value) IN (${list})
        `));
        for (const row of result.rows as LookupRow[]) {
          found.set(`${row.document_kind}:${row.document_value}`, { id: row.id, ownerId: row.owner_id, roles: parseRoles(row.roles) });
        }
      }
      return found;
    },
    async byIds(scope, ids) {
      const found = new Map<string, PartyBulkMatch>();
      const valid = [...new Set(ids.filter((id) => UUID_PATTERN.test(id)))];
      for (let start = 0; start < valid.length; start += CHUNK) {
        const list = sql.join(valid.slice(start, start + CHUNK).map((id) => sql`${id}::uuid`), sql`, `);
        const result = await database.withTenantScope(scope, (tx) => tx.execute(sql`
          SELECT id::text AS id, owner_id, roles, document_kind, document_value
            FROM public.parties
           WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND deleted_at IS NULL AND id IN (${list})
        `));
        for (const row of result.rows as LookupRow[]) found.set(row.id, { id: row.id, ownerId: row.owner_id, roles: parseRoles(row.roles) });
      }
      return found;
    },
  };
}
