import { sql } from 'drizzle-orm';

import { conversationsOfMessage, partiesOfConversations } from './party-conversations.eraser.js';
import { drizzlePrivacySubjectsStore } from './subject-requests.repository.js';

import type { FastifyInstance } from 'fastify';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { ConversationTargets } from './party-conversations.eraser.js';
import type { SubjectScope } from './subject-requests.types.js';

/*
 * R-SEG-19: a exclusão que não tem volta (conversa, arquivo, anexo, foto) confere antes se há processo aberto ligado ao que vai sair.
 * A pessoa fica travada até o fim da transação: um processo registrado ao mesmo tempo é visto ou espera.
 */

/** Não diz que existe processo a quem só atende: ele pode correr em segredo. */
export class LegalHoldError extends Error {
  readonly expose = true;
  readonly code = 'PRIVACY_LEGAL_HOLD';
  readonly statusCode = 409;

  constructor(message = 'Estes dados precisam ficar guardados agora por exigência legal, então nada foi apagado. Fale com quem administra a empresa.') {
    super(message);
    this.name = 'LegalHoldError';
  }
}

export interface LegalHoldTarget {
  partyIds: ReadonlyArray<string | null | undefined>;
  /** Documentos que o processo pode citar direto (título, parcela). */
  records?: ReadonlyArray<{ source: string; sourceId: string }>;
}

export async function underLegalHold(database: DatabaseService, tx: DatabaseTransaction, scope: SubjectScope, target: LegalHoldTarget): Promise<boolean> {
  const partyIds = [...new Set(target.partyIds.filter((id): id is string => typeof id === 'string' && id !== ''))].sort();
  if (partyIds.length > 0) {
    await tx.execute(sql`SELECT 1 FROM public.parties WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
      AND id::text IN (SELECT item.value FROM pg_catalog.jsonb_array_elements_text(${JSON.stringify(partyIds)}::jsonb) AS item(value)) ORDER BY id FOR SHARE`);
  }
  const store = drizzlePrivacySubjectsStore(database);
  for (const partyId of partyIds) if ((await store.openLegalHolds(tx, scope, partyId)).length > 0) return true;
  if (!target.records?.length) return false;
  return (await tx.execute(sql`
    SELECT 1 FROM public.privacy_legal_holds AS h
     WHERE h.tenant_id = ${scope.tenantId} AND h.company_id = ${scope.companyId} AND h.released_at IS NULL
       AND EXISTS (SELECT 1 FROM pg_catalog.jsonb_to_recordset(${JSON.stringify(target.records)}::jsonb) AS r(source text, "sourceId" text) WHERE r.source = h.source AND r."sourceId" = h.source_id)
     LIMIT 1`)).rows.length > 0;
}

export async function assertNotUnderLegalHold(database: DatabaseService, tx: DatabaseTransaction, scope: SubjectScope, target: LegalHoldTarget): Promise<void> {
  if (await underLegalHold(database, tx, scope, target)) throw new LegalHoldError();
}

type Backends = Pick<FastifyInstance, 'database' | 'config'>;

/** Sem banco fora de produção não há processo a conferir; em produção, banco fora do ar é erro e nada é apagado. */
async function withRecords({ database, config }: Backends, scope: SubjectScope, targetsOf: (tx: DatabaseTransaction) => Promise<ConversationTargets>): Promise<void> {
  const connected = await database.health().then((health) => health.status === 'connected').catch(() => false);
  if (!connected && config.get('NODE_ENV') !== 'production') return;
  await database.withTenantScope(scope, async (tx) => assertNotUnderLegalHold(database, tx, scope, { partyIds: await partiesOfConversations(tx, scope, await targetsOf(tx)) }));
}

/** Antes de excluir a conversa guardada pela Sofia (a memória dela sai junto). */
export async function assertConversationRecordFree(app: Backends, scope: SubjectScope, recordId: string): Promise<void> {
  await withRecords(app, scope, async () => ({ conversationIds: [], recordIds: [recordId], phones: new Set(), doubtful: 0 }));
}

/** Antes de apagar um arquivo: ele pode ser de uma conversa. */
export async function assertAssetFree(app: Backends, scope: SubjectScope, assetId: string): Promise<void> {
  await withRecords(app, scope, async (tx) => ({
    conversationIds: (await tx.execute(sql`SELECT DISTINCT conversation_id::text AS id FROM public.inbox_messages
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND media_asset_id = ${assetId}::uuid`)).rows.map((row) => String(row.id)),
    recordIds: [], phones: new Set(), doubtful: 0,
  }));
}

/** De quem é a mensagem que gerou um item da memória da Sofia; nada achado: lista vazia. */
export async function partiesOfMessage(tx: DatabaseTransaction, scope: SubjectScope, messageId: string): Promise<string[]> {
  return partiesOfConversations(tx, scope, await conversationsOfMessage(tx, scope, messageId));
}