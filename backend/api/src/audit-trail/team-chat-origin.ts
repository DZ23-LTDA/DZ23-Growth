import { sql } from 'drizzle-orm';

import type { DatabaseService } from '../database/index.js';
import type { AnonymizedSubjectCandidate } from './anonymized-subjects.js';
import type { AuditTrailRepository, AuditTrailScope } from './audit-trail.repository.js';
import type { AuditChanges } from './audit-trail.schema.js';

/**
 * SEG-13: tarefa e conversa que nasceram no chat de uma pessoa da equipe com a Sofia. A trilha não se altera, e eventos antigos
 * guardam o texto da conversa: ele não sai na leitura, para ninguém. O que decide é a ORIGEM do registro, e não cada evento: a edição
 * feita depois não repete o canal. A tarefa de conversa com cliente sai como foi gravada.
 */
export const TEAM_CHAT_RESOURCES: ReadonlySet<string> = new Set(['tasks', 'whatsapp']);
const TEAM_CHAT_PROVIDER = 'web_chat';

/** Ids dos eventos cujo registro nasceu no chat da equipe. Erro ao consultar propaga: a leitura falha em vez de sair com o texto. */
export type TeamChatOriginResolver = (scope: AuditTrailScope, events: readonly AnonymizedSubjectCandidate[]) => Promise<ReadonlySet<string>>;

const normalizeKey = (key: string) => key.replace(/[_\s-]/gu, '').toLowerCase();
/** Tarefa: o texto da conversa sai; prazo, situação, responsável e o resto ficam. */
const TASK_TEXT_KEYS: ReadonlySet<string> = new Set(['summary', 'customersummary', 'sofiasummary']);
/** Conversa: só o que não é conteúdo. Campo novo que ninguém classificou não sai. */
const THREAD_KEPT_KEYS: ReadonlySet<string> = new Set(['recordtype', 'type', 'channel', 'provider', 'status', 'priority', 'assignee', 'unread', 'createdat', 'updatedat']);

export function withoutTeamChatText<T extends { resource: string; changes: AuditChanges | null }>(event: T): T {
  if (event.changes === null) return event;
  const keep = (key: string) => (event.resource === 'whatsapp' ? THREAD_KEPT_KEYS.has(normalizeKey(key)) : !TASK_TEXT_KEYS.has(normalizeKey(key)));
  return { ...event, changes: Object.fromEntries(Object.entries(event.changes).filter(([key]) => keep(key))) as AuditChanges };
}

const candidatesOf = (events: readonly AnonymizedSubjectCandidate[]) => events.filter((event) => TEAM_CHAT_RESOURCES.has(event.resource) && event.recordId !== null && event.changes !== null);
const keyOf = (event: { resource: string; recordId: string | null }) => `${event.resource}:${event.recordId}`;
const bornInTeamChat = (changes: AuditChanges | null) => Array.isArray(changes?.provider) && changes.provider.includes(TEAM_CHAT_PROVIDER);

/** Sem banco (testes e desenvolvimento): pelos eventos do próprio registro. */
export function trailTeamChatOrigins(trail: Pick<AuditTrailRepository, 'listByRecord'>): TeamChatOriginResolver {
  return async (scope, events) => {
    const known = new Map<string, Promise<boolean>>();
    const hits = new Set<string>();
    for (const event of candidatesOf(events)) {
      const key = keyOf(event);
      if (!known.has(key)) known.set(key, trail.listByRecord(scope, event.resource, event.recordId!, 100).then((all) => all.some((item) => bornInTeamChat(item.changes))));
      if (await known.get(key)!) hits.add(event.id);
    }
    return hits;
  };
}

/**
 * Postgres: uma consulta por página, com o inquilino e a empresa no WHERE além da RLS. Vale o canal gravado no registro (também o
 * excluído) ou em qualquer evento dele na trilha.
 */
export function postgresTeamChatOrigins(database: Pick<DatabaseService, 'withTenantScope'>): TeamChatOriginResolver {
  return async (scope, events) => {
    const candidates = candidatesOf(events);
    if (candidates.length === 0) return new Set<string>();
    const wanted = JSON.stringify([...new Map(candidates.map((event) => [keyOf(event), { resource: event.resource, id: event.recordId }])).values()]);
    const { tenantId, companyId } = scope;
    const found = await database.withTenantScope(scope, async (tx) => tx.execute(sql`
      SELECT r.resource, r.id FROM pg_catalog.jsonb_to_recordset(${wanted}::jsonb) AS r(resource text, id text)
       WHERE EXISTS (SELECT 1 FROM public.audit_trail AS a
                      WHERE a.tenant_id = ${tenantId} AND a.company_id = ${companyId} AND a.resource = r.resource AND a.record_id = r.id
                        AND a.changes -> 'provider' @> ${JSON.stringify([TEAM_CHAT_PROVIDER])}::jsonb)
          OR EXISTS (SELECT 1 FROM public.workspace_records AS w
                      WHERE w.tenant_id = ${tenantId} AND w.company_id = ${companyId} AND w.resource = r.resource AND w.id = CASE WHEN r.id ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN r.id::uuid END
                        AND w.data ->> 'provider' = ${TEAM_CHAT_PROVIDER})`));
    const origins = new Set((found.rows as Array<{ resource: string; id: string }>).map((row) => `${row.resource}:${row.id}`));
    return new Set(candidates.filter((event) => origins.has(keyOf(event))).map((event) => event.id));
  };
}