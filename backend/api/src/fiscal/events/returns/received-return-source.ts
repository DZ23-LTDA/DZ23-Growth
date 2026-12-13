/**
 * F4-E4: a nota RECEBIDA (F1, `fiscal_received_documents`) e o XML completo que o DZ23 guardou (G1,
 * `fiscal_document_files` kind `xml_recebido`) para a devolução de compra. A linha é lida na transação da empresa (RLS); o
 * arquivo é baixado do storage DEPOIS, fora da transação (nunca segura conexão do banco durante a rede).
 */

import { sql } from 'drizzle-orm';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService } from '../../../database/index.js';
import type { ReceivedReturnRecord, ReceivedReturnSource } from './return-originals.js';

type Executor = { execute(query: SQL): Promise<{ rows: unknown[] }> };
type Row = { id: string; model: string; access_key: string; provider_status: string; establishment_id: string; object_key: string | null };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export function postgresReceivedReturnSource(database: DatabaseService, storage: { getObject(key: string): Promise<{ body: Uint8Array }> } | undefined): ReceivedReturnSource {
  return {
    async load(scope, receivedId): Promise<ReceivedReturnRecord | null> {
      if (!UUID.test(receivedId)) return null;
      const row = await database.withTenantScope(scope, async (tx) => {
        const result = await (tx as unknown as Executor).execute(sql`SELECT r.id::text AS id, r.model, r.access_key, r.provider_status,
            r.establishment_id::text AS establishment_id,
            (SELECT f.object_key FROM public.fiscal_document_files AS f
              WHERE f.tenant_id = r.tenant_id AND f.company_id = r.company_id AND f.received_id = r.id AND f.kind = 'xml_recebido'
              ORDER BY f.created_at DESC LIMIT 1) AS object_key
          FROM public.fiscal_received_documents AS r
          WHERE r.tenant_id = ${scope.tenantId}::uuid AND r.company_id = ${scope.companyId}::uuid AND r.id = ${receivedId}::uuid`);
        return (result.rows as Row[])[0] ?? null;
      });
      if (!row) return null;
      const xml = row.object_key && storage ? (await storage.getObject(row.object_key)).body : null;
      return { receivedId: row.id, model: row.model, accessKey: row.access_key, providerStatus: row.provider_status, establishmentId: row.establishment_id, xml };
    },
  };
}
