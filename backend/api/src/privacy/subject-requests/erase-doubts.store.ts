import { sql } from 'drizzle-orm';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/index.js';
import type { EraseDoubtDecision, EraseDoubtKind, EraseDoubtReason, SubjectScope } from './subject-requests.types.js';

/** SEG-13: as linhas de `privacy_erase_doubts`; a decisão está em `erase-doubts.ts`. */
export interface NewEraseDoubt {
  kind: EraseDoubtKind;
  reason: EraseDoubtReason;
  label?: string | null;
  conversationIds?: readonly string[];
  recordIds?: readonly string[];
  sofiaIds?: readonly string[];
}

export interface StoredEraseDoubt extends Required<NewEraseDoubt> {
  id: string;
  partyId: string;
  decision: EraseDoubtDecision | null;
}

const byRequest = (scope: SubjectScope, requestId: string): SQL => sql`tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND request_id = ${requestId}::uuid`;

export async function insertEraseDoubts(tx: DatabaseTransaction, scope: SubjectScope, input: { requestId: string; partyId: string; doubts: readonly NewEraseDoubt[] }): Promise<void> {
  if (input.doubts.length === 0) return;
  const rows = input.doubts.map(({ kind, reason, label, conversationIds, recordIds, sofiaIds }) => ({ kind, reason, label: label?.slice(0, 200) ?? null, conversations: conversationIds ?? [], records: recordIds ?? [], sofia: sofiaIds ?? [] }));
  await tx.execute(sql`
    INSERT INTO public.privacy_erase_doubts (tenant_id, company_id, request_id, party_id, kind, reason, label, conversation_ids, record_ids, sofia_ids)
    SELECT ${scope.tenantId}, ${scope.companyId}, ${input.requestId}::uuid, ${input.partyId}, d.kind, d.reason, d.label, d.conversations, d.records, d.sofia
      FROM pg_catalog.jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS d(kind text, reason text, label text, conversations jsonb, records jsonb, sofia jsonb)`);
}

export async function openEraseDoubts(tx: DatabaseTransaction, scope: SubjectScope, requestId: string): Promise<StoredEraseDoubt[]> {
  return read(tx, sql`${byRequest(scope, requestId)} AND decision IS NULL ORDER BY created_at, id`);
}

/** Travada até o fim da transação: duas pessoas não decidem o mesmo item ao mesmo tempo. */
export async function lockEraseDoubt(tx: DatabaseTransaction, scope: SubjectScope, requestId: string, id: string): Promise<StoredEraseDoubt | null> {
  // A política de escrita só deixa travar a linha em aberto; a já decidida é só lida.
  return (await read(tx, sql`${byRequest(scope, requestId)} AND id = ${id}::uuid AND decision IS NULL FOR UPDATE`))[0]
    ?? (await read(tx, sql`${byRequest(scope, requestId)} AND id = ${id}::uuid`))[0] ?? null;
}

export async function decideEraseDoubt(tx: DatabaseTransaction, scope: SubjectScope, requestId: string, id: string, input: { decision: EraseDoubtDecision; actorId: string }): Promise<void> {
  await tx.execute(sql`UPDATE public.privacy_erase_doubts SET decision = ${input.decision}, decided_by = ${input.actorId}, decided_at = pg_catalog.now(), label = NULL,
      conversation_ids = '[]'::jsonb, record_ids = '[]'::jsonb, sofia_ids = '[]'::jsonb WHERE ${byRequest(scope, requestId)} AND id = ${id}::uuid AND decision IS NULL`);
}

/** O que ainda espera decisão, quantas conversas a decisão manteve e quantos telefones ficaram sem procurar. */
export async function eraseDoubtCounts(tx: DatabaseTransaction, scope: SubjectScope, requestId: string): Promise<{ open: number; kept: number; unsearchedPhones: number }> {
  const row = (await tx.execute(sql`SELECT pg_catalog.count(*) FILTER (WHERE decision IS NULL) AS open, pg_catalog.count(*) FILTER (WHERE decision = 'manter' AND kind <> 'telefone') AS kept,
           pg_catalog.count(*) FILTER (WHERE decision = 'manter' AND kind = 'telefone') AS unsearched
    FROM public.privacy_erase_doubts WHERE ${byRequest(scope, requestId)}`)).rows[0] as { open: unknown; kept: unknown; unsearched: unknown };
  return { open: Number(row.open), kept: Number(row.kept), unsearchedPhones: Number(row.unsearched) };
}

async function read(tx: DatabaseTransaction, where: SQL): Promise<StoredEraseDoubt[]> {
  const { rows } = await tx.execute(sql`SELECT id::text AS id, party_id, kind, reason, label, conversation_ids, record_ids, sofia_ids, decision FROM public.privacy_erase_doubts WHERE ${where}`);
  return (rows as Array<Record<string, unknown>>).map((row) => ({
    id: String(row.id), partyId: String(row.party_id), kind: row.kind as EraseDoubtKind, reason: row.reason as EraseDoubtReason, label: row.label as string | null,
    conversationIds: row.conversation_ids as string[], recordIds: row.record_ids as string[], sofiaIds: row.sofia_ids as string[], decision: row.decision as EraseDoubtDecision | null,
  }));
}
