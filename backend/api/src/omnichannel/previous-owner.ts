import { sql } from 'drizzle-orm';

import { readPhones } from '../../../shared/src/phone-numbers.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService } from '../database/index.js';
import type { InboxScope } from '../inbox/index.js';

/*
 * SEG-13: o número que mudou de dono. O que era do dono anterior continua guardado, mas sai do número: o endereço vira
 * `anterior:<troca>:<linha>`, e o evento `conversation.number_changed` diz de quem era (só os cadastros, nunca o número).
 */
export const NUMBER_CHANGED_ACTION = 'conversation.number_changed';
export const NUMBER_CHANGE_UNDONE_ACTION = 'conversation.number_change_undone';
const ARCHIVED = 'anterior:';

export const archivedAddress = (changeId: string, rowId: string): string => `${ARCHIVED}${changeId}:${rowId}`;
/** O número que saiu com um contato separado; o que vem depois da barra continua sendo da pessoa. */
export const archivedNumbers = (phone: unknown): string[] => readPhones(typeof phone === 'string' ? /^\+\d+(?= \/ )/u.exec(phone)?.[0] ?? phone : phone);
/** A troca a que um endereço separado pertence. */
export const changeIdOf = (address: unknown): string | undefined => (isArchivedAddress(address) ? String(address).split(':')[1] : undefined);

export const isArchivedAddress = (address: unknown): boolean => typeof address === 'string' && address.startsWith(ARCHIVED);
export const archivedAddressSql = (address: SQL): SQL => sql`COALESCE(${address} LIKE ${`${ARCHIVED}%`}, false)`;

/** Conversa ou tarefa que ficou com o dono anterior (`archiveNumber` troca o endereço e guarda o antigo ao lado; desfazer devolve). */
export const isPreviousOwnerRecord = (record: Readonly<Record<string, unknown>>): boolean => isArchivedAddress(record.contactWaId) || typeof record.previousContactWaId === 'string';
export const previousOwnerRecordSql = (data: SQL): SQL => sql`(${archivedAddressSql(sql`(${data} ->> 'contactWaId')`)} OR ${data} ->> 'previousContactWaId' IS NOT NULL)`;

/** Os cadastros de quem era este endereço; vazio se ele ainda é de quem escreve por ele. */
export const previousOwnersSql = (scope: InboxScope, address: SQL): SQL => sql`ARRAY(SELECT pg_catalog.lower(owner.value) FROM public.inbox_audit_events AS change
    CROSS JOIN LATERAL pg_catalog.jsonb_array_elements_text(change.metadata -> 'partyIds') AS owner(value)
   WHERE ${archivedAddressSql(address)} AND change.tenant_id = ${scope.tenantId} AND change.company_id = ${scope.companyId}
     AND change.action = ${NUMBER_CHANGED_ACTION} AND change.metadata ->> 'changeId' = pg_catalog.split_part(${address}, ':', 2))`;

/** Uma mensagem de quem era o número antes da troca: a caixa de entrada, a conversa da Sofia ou o registro dela dizem de quem é. */
export async function isPreviousOwnerMessage(database: Pick<DatabaseService, 'withTenantScope'>, scope: InboxScope, messageId: string): Promise<boolean> {
  const result = await database.withTenantScope(scope, (tx) => tx.execute(sql`
    SELECT 1 FROM public.inbox_messages AS m
      JOIN public.inbox_conversations AS c ON c.tenant_id = m.tenant_id AND c.company_id = m.company_id AND c.id = m.conversation_id
      JOIN public.inbox_contacts AS i ON i.tenant_id = c.tenant_id AND i.company_id = c.company_id AND i.id = c.contact_id
     WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.provider_message_id = ${messageId} AND ${archivedAddressSql(sql`i.external_id`)}
    UNION ALL
    SELECT 1 FROM public.sofia_conversation_log WHERE tenant_id::text = ${scope.tenantId} AND company_id::text = ${scope.companyId} AND message_id = ${messageId} AND ${archivedAddressSql(sql`contact_wa_id`)}
    UNION ALL
    SELECT 1 FROM public.workspace_records AS w WHERE w.tenant_id = ${scope.tenantId} AND w.company_id = ${scope.companyId} AND w.resource = 'whatsapp' AND w.deleted_at IS NULL
       AND ${archivedAddressSql(sql`(w.data ->> 'contactWaId')`)} AND w.data @> ${JSON.stringify({ messages: [{ id: messageId }] })}::jsonb
    LIMIT 1`));
  return ((result as { rows?: unknown[] }).rows ?? []).length > 0;
}
