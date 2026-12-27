import { sql } from 'drizzle-orm';

import { normalizeBrazilPhone } from '../../dunning/channels/channel.port.js';
import { isArchivedAddress } from '../../omnichannel/previous-owner.js';

import type { DatabaseTransaction } from '../../database/connection/client.js';

/*
 * FIX-REV-B M4: de qual cliente é cada conversa da caixa de entrada, ENQUANTO o vínculo formal não existe neste branch.
 * É a regra da F7 (R-F7-03, `inbox/links/contact-match.ts`): liga só com telefone brasileiro idêntico, um único cadastro vivo na
 * empresa, ativo, e canal em que o provedor prova o número (o do chat do site é digitado). O resto é dúvida: fica com os candidatos.
 *
 * TROCA NO MERGE DA F7: `inbox_contacts.party_id` já traz o vínculo certo (`automatico` ou `confirmado`). `inboxConversationLinks`
 * passa a ler `c.party_id` e a tratar `party_link_status` 'sugerido' e 'ambiguo' como dúvida; o resto do arquivo sai.
 */
export interface InboxConversationLink {
  id: string;
  /** `null` = sem ligação certa. */
  customerId: string | null;
  /** Só na dúvida: os cadastros que podem ser o da conversa (vazio = nenhum telefone parecido). */
  candidateIds: string[];
  /** Telefone do contato no canal, normalizado; `null` = não prova quem é. */
  phone: string | null;
  status: string;
  updatedAtMs: number;
  /** O prazo que vale agora: o da primeira resposta até responder, depois o da solução (a regra do resumo operacional). */
  dueAt: string | undefined;
  assigneeId: string | undefined;
}

const E164_DIGITS = /^\+?([1-9]\d{7,14})(?:@s\.whatsapp\.net)?$/u;

/** Telefone de um endereço do canal. O "+" diz que o país já está no número: sem ele, um número dos EUA viraria DDD 15. */
export function channelPhone(...values: ReadonlyArray<unknown>): string | null {
  for (const value of values) {
    const text = typeof value === 'string' ? value.trim() : '';
    const digits = E164_DIGITS.exec(/^\+?[\d\s().-]+$/u.test(text) ? text.replace(/[\s().-]/gu, '') : text)?.[1];
    if (digits) return normalizeBrazilPhone(`+${digits}`);
  }
  return null;
}

/** O mesmo celular com ou sem o nono dígito (só quando os oito finais são de celular). */
export function ninthDigitVariant(phone: string): string | null {
  const [prefix, local] = [phone.slice(0, 4), phone.slice(4)];
  if (/^9[6-9]\d{7}$/u.test(local)) return `${prefix}${local.slice(1)}`;
  return /^[6-9]\d{7}$/u.test(local) ? `${prefix}9${local}` : null;
}

const rowsOf = (result: unknown): Array<Record<string, unknown>> => {
  const rows = (result as { rows?: unknown }).rows;
  return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
};

export async function inboxConversationLinks(tx: DatabaseTransaction, scope: { tenantId: string; companyId: string }): Promise<InboxConversationLink[]> {
  const conversations = rowsOf(await tx.execute(sql`
    SELECT c.id::text AS id, c.channel, c.status, c.assignee_actor_id, i.external_id, i.phone,
           pg_catalog.floor(extract(epoch FROM c.updated_at) * 1000)::bigint::text AS updated_ms,
           pg_catalog.to_char((CASE WHEN c.first_responded_at IS NULL THEN COALESCE(c.first_response_due_at, c.resolution_due_at) ELSE c.resolution_due_at END)
             AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS due_at
      FROM public.inbox_conversations AS c
      LEFT JOIN public.inbox_contacts AS i ON i.tenant_id = c.tenant_id AND i.company_id = c.company_id AND i.id = c.contact_id
     WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId}
     ORDER BY c.id`)).map((row) => ({ row, trusted: row.channel !== 'web_chat',
    // No chat do site a pessoa digita o telefone como quiser: só serve de candidato.
    // Número que mudou de dono: a conversa antiga não é de quem o usa hoje.
    phone: isArchivedAddress(row.external_id) ? null : row.channel === 'web_chat' ? normalizeBrazilPhone(typeof row.phone === 'string' ? row.phone : null) : channelPhone(row.external_id, row.phone) }));

  const tails = [...new Set(conversations.flatMap(({ phone }) => (phone === null ? [] : [phone.slice(-8)])))];
  const partiesByPhone = new Map<string, Map<string, boolean>>();
  if (tails.length > 0) {
    // Os oito dígitos finais separam os candidatos no banco; o número inteiro é conferido aqui, com a regra única de telefone.
    const phones = rowsOf(await tx.execute(sql`
      WITH phones AS (
        SELECT p.id, p.active, v.phone FROM public.parties AS p CROSS JOIN LATERAL (VALUES (p.phone), (p.mobile)) AS v(phone)
         WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.deleted_at IS NULL AND p.anonymized_at IS NULL AND v.phone IS NOT NULL
        UNION ALL
        SELECT p.id, p.active, t.phone FROM public.party_contacts AS t
          JOIN public.parties AS p ON p.tenant_id = t.tenant_id AND p.company_id = t.company_id AND p.id = t.party_id AND p.deleted_at IS NULL AND p.anonymized_at IS NULL
         WHERE t.tenant_id = ${scope.tenantId} AND t.company_id = ${scope.companyId} AND t.deleted_at IS NULL AND t.phone IS NOT NULL)
      SELECT id::text AS id, active, phone FROM phones
       WHERE pg_catalog."right"(pg_catalog.regexp_replace(phone, '[^0-9]', '', 'g'), 8) = ANY (${`{${tails.join(',')}}`}::text[])`));
    for (const row of phones) {
      const phone = normalizeBrazilPhone(String(row.phone));
      if (phone === null) continue;
      const owners = partiesByPhone.get(phone) ?? new Map<string, boolean>();
      owners.set(String(row.id), row.active === true);
      partiesByPhone.set(phone, owners);
    }
  }

  return conversations.map(({ row, trusted, phone }) => {
    const exact = phone === null ? undefined : partiesByPhone.get(phone);
    const variant = phone === null ? null : ninthDigitVariant(phone);
    const candidates = new Set([...(exact?.keys() ?? []), ...(variant === null ? [] : partiesByPhone.get(variant)?.keys() ?? [])]);
    const [only] = candidates;
    const certain = trusted && only !== undefined && candidates.size === 1 && exact?.get(only) === true;
    return {
      id: String(row.id), customerId: certain ? only : null, candidateIds: certain ? [] : [...candidates].sort(), phone: trusted ? phone : null,
      status: String(row.status), updatedAtMs: Number(row.updated_ms), dueAt: typeof row.due_at === 'string' ? row.due_at : undefined,
      assigneeId: typeof row.assignee_actor_id === 'string' ? row.assignee_actor_id : undefined,
    };
  });
}
