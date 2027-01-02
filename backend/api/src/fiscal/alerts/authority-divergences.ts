/**
 * F4-102: notas autorizadas em que o valor da autoridade difere do calculado pelo DZ23 e que ninguém conferiu — fonte do aviso do sino.
 * "Só os seus": só as notas cuja operação de origem é da pessoa. Uma nota conta uma vez, mesmo com base e valor diferentes.
 */
import { sql } from 'drizzle-orm';

import type { DatabaseService } from '../../database/index.js';
import type { FiscalEnvironment } from '../providers/index.js';
import type { FiscalScope } from '../issuance/fiscal-document.types.js';

export type AuthorityDivergenceNote = { documentId: string; type: string; number: string | null; environment: FiscalEnvironment; detectedAt: string };
export type AuthorityDivergencesQuery = { owner?: string; limit: number };

export interface AuthorityDivergencesSource {
  list(scope: FiscalScope, query: AuthorityDivergencesQuery): Promise<{ count: number; items: AuthorityDivergenceNote[] }>;
}

type Row = { id: string; type: string; number: string | null; environment: FiscalEnvironment; detected_at: string; total_count: string | number };

export function postgresAuthorityDivergences(database: DatabaseService): AuthorityDivergencesSource {
  return {
    async list(scope, query) {
      const owner = query.owner === undefined ? sql`` : sql` AND d.origin_owner_id = ${query.owner}`;
      const result = await database.withTenantScope(scope, (tx) => tx.execute(sql`
        SELECT d.id::text AS id, d.type, d.number, d.environment,
               pg_catalog.to_char(pg_catalog.max(v.detected_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS detected_at,
               pg_catalog.count(*) OVER () AS total_count
          FROM public.fiscal_authority_divergences AS v
          JOIN public.fiscal_documents AS d ON d.tenant_id = v.tenant_id AND d.company_id = v.company_id AND d.id = v.document_id
         WHERE v.tenant_id = ${scope.tenantId}::uuid AND v.company_id = ${scope.companyId}::uuid AND v.reviewed_at IS NULL
           AND d.canonical_status IN ('autorizada', 'cancelamento_pendente')${owner}
         GROUP BY d.id, d.type, d.number, d.environment
         ORDER BY pg_catalog.max(v.detected_at) DESC, d.id
         LIMIT ${query.limit}`));
      const rows = result.rows as Row[];
      return {
        count: rows.length === 0 ? 0 : Number(rows[0]!.total_count),
        items: rows.map((row) => ({ documentId: row.id, type: row.type, number: row.number, environment: row.environment, detectedAt: row.detected_at })),
      };
    },
  };
}

/** App de teste e testes de rota: lista fixa filtrada como no Postgres (empresa, dono, limite). */
export function inMemoryAuthorityDivergences(rows: ReadonlyArray<AuthorityDivergenceNote & FiscalScope & { ownerId: string }>): AuthorityDivergencesSource {
  return {
    async list(scope, query) {
      const matching = rows.filter((row) => row.tenantId === scope.tenantId && row.companyId === scope.companyId && (query.owner === undefined || row.ownerId === query.owner))
        .sort((a, b) => (a.detectedAt < b.detectedAt ? 1 : -1));
      return {
        count: matching.length,
        items: matching.slice(0, query.limit).map(({ documentId, type, number, environment, detectedAt }) => ({ documentId, type, number, environment, detectedAt })),
      };
    },
  };
}
