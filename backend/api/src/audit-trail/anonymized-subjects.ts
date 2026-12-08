import { sql } from 'drizzle-orm';

import { LEGACY_FINANCE_TITLE_RESOURCE } from '../finance/legacy/legacy-finance-resources.js';
import { isIdentifierAuditKey } from './redact.js';

import type { DatabaseService } from '../database/index.js';
import type { AuditTrailScope } from './audit-trail.repository.js';
import type { AuditChanges } from './audit-trail.schema.js';

/**
 * F2-FIX8 (LGPD): a trilha é imutável (o app só insere), então a anonimização da H3
 * (`parties.anonymized_at`) não apaga as fotos antigas gravadas nela. A proteção é na LEITURA: todo
 * evento ligado a uma pessoa anonimizada sai com o resumo genérico e os valores pessoais de `changes`
 * trocados por "[anonimizado LGPD]" — na lista (`GET /api/audit`), no histórico do registro e no CSV.
 *
 * Evento "ligado à pessoa":
 *   - do próprio cadastro: `resource = 'parties'` e `recordId` = a pessoa (inclui `credit.check`);
 *   - com `partyId` (antes ou depois) em `changes`, de qualquer recurso;
 *   - de venda/orçamento/pedido, oportunidade, contrato ou título (`finance`) cuja linha ATUAL aponta
 *     para a pessoa (o resumo desses eventos leva o nome: "Venda nº 7 confirmada para Maria").
 * Fora: `privacy_requests` — os eventos do pedido LGPD não gravam dado pessoal (protocolo, contagens)
 * e são a prova da própria anonimização. A guarda legal fica em `privacy_retention_records` e nunca
 * entra na trilha.
 */
export const AUDIT_ANONYMIZED = '[anonimizado LGPD]';

/** Recursos cujos eventos nunca carregam dado pessoal da pessoa (ver acima). */
const EXEMPT_RESOURCES: ReadonlySet<string> = new Set(['privacy_requests']);

/**
 * Campos de `changes` que seguem legíveis no evento redigido: identificadores (`partyId`, `ownerId`,
 * `creditCheckId`...) e dados de negócio sem pessoa (papéis, situação, totais). Qualquer outro campo
 * (nome, nome fantasia, inscrições, tags, limite de crédito, título...) vira "[anonimizado LGPD]":
 * campo novo que ninguém classificou sai redigido (falha fechada).
 */
const KEPT_CHANGE_KEYS: ReadonlySet<string> = new Set([
  'roles', 'kind', 'active', 'isDemo', 'status', 'number', 'origin', 'issueDate', 'totals', 'installments',
  'itemCount', 'provider', 'legalBasis', 'position', 'probabilityBp', 'retentionUntil', 'retainedRecords', 'cleared',
]);

/** Rótulo do resumo genérico por recurso. */
const RESOURCE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  parties: 'cadastro de pessoa',
  sales_documents: 'documento de venda',
  crm_opportunities: 'oportunidade',
  sales_contracts: 'contrato',
  finance: 'lançamento financeiro',
  // F3-H1: eventos do financeiro novo que chegam à pessoa.
  // F3-FIX5: título e parcela do razão (os recursos que a busca do titular já casa) também têm rótulo.
  fin_documents: 'título financeiro',
  fin_installments: 'parcela',
  fin_settlements: 'baixa',
  fin_renegotiations: 'renegociação',
  fin_document_attachments: 'anexo de título',
  charges: 'cobrança',
  pix_mandates: 'Pix Automático',
});

export type AnonymizableAuditEvent = {
  resource: string;
  action: string;
  summary: string;
  changes: AuditChanges | null;
};

/** Resumo sem conteúdo: a ação e o recurso continuam nos próprios campos do evento. */
export function anonymizedAuditSummary(resource: string): string {
  return `Evento de ${RESOURCE_LABELS[resource] ?? 'registro'} de titular anonimizado: ${AUDIT_ANONYMIZED}`;
}

/** Cópia do evento com o resumo genérico e os valores pessoais de `changes` redigidos (lado nulo fica nulo). */
export function redactAnonymizedAuditEvent<T extends AnonymizableAuditEvent>(event: T): T {
  const changes = event.changes === null ? null : Object.fromEntries(Object.entries(event.changes).map(([key, pair]) => {
    if (KEPT_CHANGE_KEYS.has(key) || isIdentifierAuditKey(key)) return [key, pair];
    const [before, after] = Array.isArray(pair) ? pair : [pair, pair];
    return [key, [redactSide(before), redactSide(after)]];
  })) as AuditChanges;
  return { ...event, summary: anonymizedAuditSummary(event.resource), changes };
}

function redactSide(value: unknown): unknown {
  return value === null || value === undefined ? null : AUDIT_ANONYMIZED;
}

/** O mínimo que a resolução precisa de cada evento. */
export type AnonymizedSubjectCandidate = {
  id: string;
  resource: string;
  recordId: string | null;
  changes: AuditChanges | null;
};

/**
 * Devolve os ids dos eventos ligados a pessoa anonimizada (no escopo da sessão). Erro ao consultar
 * propaga: a leitura falha em vez de sair com o dado pessoal (falha fechada).
 */
export type AnonymizedSubjectResolver = (
  scope: AuditTrailScope,
  events: readonly AnonymizedSubjectCandidate[],
) => Promise<ReadonlySet<string>>;

export const noAnonymizedSubjects: AnonymizedSubjectResolver = async () => new Set<string>();

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function asUuid(value: unknown): string | null {
  return typeof value === 'string' && uuidPattern.test(value.trim()) ? value.trim().toLowerCase() : null;
}

/** Pessoas citadas direto no evento: o cadastro do próprio evento e o `partyId` de `changes`. */
export function directPartyIds(event: AnonymizedSubjectCandidate): string[] {
  if (EXEMPT_RESOURCES.has(event.resource)) return [];
  const ids = new Set<string>();
  if (event.resource === 'parties') {
    const own = asUuid(event.recordId);
    if (own) ids.add(own);
  }
  const pair = event.changes?.partyId;
  for (const side of Array.isArray(pair) ? pair : []) {
    const id = asUuid(side);
    if (id) ids.add(id);
  }
  return [...ids];
}

/**
 * Sem banco (testes e desenvolvimento): só as pessoas citadas direto no evento, conferidas por
 * `isAnonymized`. A venda/oportunidade achada pelo registro é só no Postgres.
 */
export function inMemoryAnonymizedSubjects(
  isAnonymized: (scope: AuditTrailScope, partyId: string) => boolean | Promise<boolean>,
): AnonymizedSubjectResolver {
  return async (scope, events) => {
    const cache = new Map<string, Promise<boolean>>();
    const check = (id: string) => {
      if (!cache.has(id)) cache.set(id, Promise.resolve(isAnonymized(scope, id)));
      return cache.get(id)!;
    };
    const hits = new Set<string>();
    await Promise.all(events.map(async (event) => {
      for (const id of directPartyIds(event)) {
        if (await check(id)) {
          hits.add(event.id);
          return;
        }
      }
    }));
    return hits;
  };
}

/**
 * F3-C4: eventos de PARCELA (`fin_installments`) e do título antigo (o registro antigo e a parcela do
 * razão têm o MESMO id, C3) chegam à pessoa pelo documento do razão — nunca pelo JSON antigo.
 */
const INSTALLMENT_RESOURCES: readonly string[] = ['fin_installments', LEGACY_FINANCE_TITLE_RESOURCE];

/** Recursos cuja linha atual aponta a pessoa (`party_id`); F3-C4: o título pelo razão (`fin_documents.party_id`). */
const LOOKUP_RESOURCES: ReadonlySet<string> = new Set(['sales_documents', 'crm_opportunities', 'sales_contracts', 'fin_documents', ...INSTALLMENT_RESOURCES,
  // F3-H1: eventos do financeiro que chegam à pessoa pela baixa, renegociação, anexo, cobrança ou Pix Automático.
  'fin_settlements', 'fin_renegotiations', 'fin_document_attachments', 'charges', 'pix_mandates']);

/**
 * Postgres: uma consulta por página de eventos, dentro de `withTenantScope` (RLS das tabelas) e com
 * o inquilino e a empresa também no WHERE. Lê só ids (nunca nome nem documento da pessoa).
 */
export class PostgresAnonymizedSubjects {
  constructor(private readonly database: Pick<DatabaseService, 'withTenantScope'>) {}

  readonly resolve: AnonymizedSubjectResolver = async (scope, events) => {
    const rows = events.flatMap((event, index) => {
      if (EXEMPT_RESOURCES.has(event.resource)) return [];
      const direct = directPartyIds(event);
      const lookup = LOOKUP_RESOURCES.has(event.resource) ? asUuid(event.recordId) : null;
      if (direct.length === 0 && lookup === null) return [];
      const directArray = direct.length === 0
        ? sql`ARRAY[]::text[]`
        : sql`ARRAY[${sql.join(direct.map((id) => sql`${id}`), sql`, `)}]::text[]`;
      return [sql`(${index}::integer, ${event.resource}::text, ${lookup}::uuid, ${directArray})`];
    });
    if (rows.length === 0) return new Set<string>();
    const { tenantId, companyId } = scope;
    const found = await this.database.withTenantScope(scope, async (tx) => tx.execute(sql`
      SELECT DISTINCT ev.idx
        FROM (VALUES ${sql.join(rows, sql`, `)}) AS ev(idx, resource, rid, direct)
        CROSS JOIN LATERAL (
          SELECT pg_catalog.unnest(ev.direct) AS party_id
          UNION ALL
          SELECT s.party_id::text FROM public.sales_documents s
           WHERE ev.resource = 'sales_documents' AND s.tenant_id = ${tenantId} AND s.company_id = ${companyId} AND s.id = ev.rid
          UNION ALL
          SELECT o.party_id::text FROM public.crm_opportunities o
           WHERE ev.resource = 'crm_opportunities' AND o.tenant_id = ${tenantId} AND o.company_id = ${companyId} AND o.id = ev.rid
          UNION ALL
          SELECT c.party_id::text FROM public.sales_contracts c
           WHERE ev.resource = 'sales_contracts' AND c.tenant_id = ${tenantId} AND c.company_id = ${companyId} AND c.id = ev.rid
          UNION ALL
          SELECT d.party_id::text FROM public.fin_documents d
           WHERE ev.resource = 'fin_documents' AND d.tenant_id = ${tenantId} AND d.company_id = ${companyId} AND d.id = ev.rid
          UNION ALL
          SELECT d.party_id::text FROM public.fin_installments i
            JOIN public.fin_documents d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
           WHERE ev.resource = ANY(${`{${INSTALLMENT_RESOURCES.join(',')}}`}::text[]) AND i.tenant_id = ${tenantId} AND i.company_id = ${companyId} AND i.id = ev.rid
          UNION ALL
          SELECT d.party_id::text FROM public.fin_settlements s
            JOIN public.fin_installments i ON i.tenant_id = s.tenant_id AND i.company_id = s.company_id AND i.id = s.installment_id
            JOIN public.fin_documents d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
           WHERE ev.resource = 'fin_settlements' AND s.tenant_id = ${tenantId} AND s.company_id = ${companyId} AND s.id = ev.rid
          UNION ALL
          SELECT r.party_id::text FROM public.fin_renegotiations r
           WHERE ev.resource = 'fin_renegotiations' AND r.tenant_id = ${tenantId} AND r.company_id = ${companyId} AND r.id = ev.rid
          UNION ALL
          SELECT d.party_id::text FROM public.fin_document_attachments a
            JOIN public.fin_documents d ON d.tenant_id = a.tenant_id AND d.company_id = a.company_id AND d.id = a.document_id
           WHERE ev.resource = 'fin_document_attachments' AND a.tenant_id = ${tenantId} AND a.company_id = ${companyId} AND a.id = ev.rid
          UNION ALL
          SELECT d.party_id::text FROM public.fin_charges c
            JOIN public.fin_installments i ON i.tenant_id = c.tenant_id AND i.company_id = c.company_id AND i.id = c.installment_id
            JOIN public.fin_documents d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
           WHERE ev.resource = 'charges' AND c.tenant_id = ${tenantId} AND c.company_id = ${companyId} AND c.id = ev.rid
          UNION ALL
          SELECT m.party_id::text FROM public.fin_pix_mandates m
           WHERE ev.resource = 'pix_mandates' AND m.tenant_id = ${tenantId} AND m.company_id = ${companyId} AND m.id = ev.rid
        ) AS candidate
        JOIN public.parties p
          ON p.tenant_id = ${tenantId} AND p.company_id = ${companyId}
         AND p.anonymized_at IS NOT NULL AND p.id::text = candidate.party_id
    `));
    const hits = new Set<string>();
    for (const row of found.rows as Array<{ idx: number | string }>) {
      const event = events[Number(row.idx)];
      if (event) hits.add(event.id);
    }
    return hits;
  };
}
