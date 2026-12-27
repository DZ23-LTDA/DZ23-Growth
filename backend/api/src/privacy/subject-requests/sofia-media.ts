import { sql } from 'drizzle-orm';

import { channelPhones, comparePhones } from '../../../../shared/src/phone-numbers.js';
import { companyHasLegalHold } from './legal-hold-guard.js';
import { inList, mayHavePhone } from './legal-hold-reach.js';

import type { DatabaseTransaction } from '../../database/index.js';
import type { SubjectScope } from './subject-requests.types.js';

/*
 * SEG-13: os arquivos que o cliente mandou à Sofia (`sofia_media_files`). Quem apaga mensagem, conversa ou pessoa pergunta aqui quais arquivos vão
 * junto e os entrega à fila do apagamento (`erase-jobs.ts`), que confere o processo aberto e repete o que falhar.
 */
export async function sofiaMediaOfMessages(tx: DatabaseTransaction, scope: SubjectScope, messageIds: readonly string[]): Promise<string[]> {
  return messageIds.length === 0 ? [] : (await sofiaMediaOf(tx, scope, { messageIds, phones: [] })).map((file) => file.id);
}

/** Os destas mensagens e os que chegaram destes números, sem dúvida. */
export async function sofiaMediaOf(tx: DatabaseTransaction, scope: SubjectScope, find: { messageIds: readonly string[]; phones: readonly string[] }): Promise<Array<{ id: string; messageId: string }>> {
  if (find.messageIds.length + find.phones.length === 0) return [];
  const wanted = new Set(find.messageIds);
  return (await tx.execute(sql`SELECT id::text AS id, message_id, contact_wa_id FROM public.sofia_media_files
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND (message_id IN ${inList(find.messageIds)} OR ${mayHavePhone(sql`contact_wa_id`, find.phones)})`)).rows
    .map((row) => ({ id: String(row.id), messageId: String(row.message_id), contact: row.contact_wa_id }))
    .filter((file) => wanted.has(file.messageId) || comparePhones(channelPhones(file.contact), find.phones) === 'same')
    .map(({ id, messageId }) => ({ id, messageId }));
}

export interface ExpiredSofiaMedia { expired: number; held: number }

/** Quantos passaram do prazo. Só conta: tirar pelo prazo espera a confirmação dos prazos. Com processo aberto na empresa, contam como guardados. */
export async function countExpiredSofiaMedia(tx: DatabaseTransaction, scope: SubjectScope): Promise<ExpiredSofiaMedia> {
  const total = Number(((await tx.execute(sql`SELECT count(*)::int AS n FROM public.sofia_media_files
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND keep_until <= pg_catalog.now()`)).rows[0] as { n: unknown }).n);
  return await companyHasLegalHold(tx, scope) ? { expired: 0, held: total } : { expired: total, held: 0 };
}
