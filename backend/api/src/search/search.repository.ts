import { sql } from 'drizzle-orm';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService } from '../database/index.js';
import type { SearchType } from './search-text.js';

/**
 * Leitura da busca (F1-G1). O repositório só ESTREITA: aplica a empresa (além do RLS), o termo e as
 * pistas de acesso que o serviço calculou (dono do registro, contas, centros de custo, unidades).
 * Quem decide se cada registro pode ser visto é o serviço, com decideAccess, registro a registro.
 */
export type SearchTypeFilter = {
  type: SearchType;
  /** Só registros deste dono (`data.ownerId`; nota: quem emitiu; conversa: atendente). Perfil com ownOnly. */
  ownerId?: string;
  /** Só lançamentos destas contas (perfil com escopo de conta). Lista vazia: nenhum. */
  bankAccountIds?: string[];
  /** Só lançamentos destes centros de custo (perfil com escopo de centro). Lista vazia: nenhum. */
  costCenterIds?: string[];
  /** Unidades de negócio do usuário (tarefas e compras), como na listagem de registros. */
  businessUnitIds?: string[];
};

export type SearchRepositoryInput = {
  tenantId: string;
  companyId: string;
  /** Termo com os curingas do LIKE já escapados (a normalização é do banco). */
  term: string;
  /** Forma compacta (só letras e dígitos) para documento e telefone com máscara. */
  compact: string | null;
  types: SearchTypeFilter[];
  /** Quantos resultados por tipo o serviço devolve; o repositório traz uma folga de candidatos. */
  perTypeLimit: number;
};

export type SearchCandidate = {
  type: SearchType;
  id: string;
  /** Só os campos que a busca usa (título, subtítulo, acesso, demonstração). */
  data: Record<string, unknown>;
  createdBy: string | null;
};

export interface SearchRepository {
  search(input: SearchRepositoryInput): Promise<SearchCandidate[]>;
}

/** Folga de candidatos por tipo: o serviço ainda filtra por acesso antes de cortar em perTypeLimit. */
export const SEARCH_CANDIDATE_FACTOR = 4;
const MAX_CANDIDATES_PER_TYPE = 50;

/** Recurso de workspace_records de cada tipo guardado ali. */
const WORKSPACE_RESOURCE: Readonly<Partial<Record<SearchType, string>>> = Object.freeze({
  customer: 'contacts',
  product: 'products',
  sale: 'deals',
  finance: 'finance',
  purchase: 'purchases',
  contract: 'contracts',
  document: 'documents',
  task: 'tasks',
});

/** Campos de data devolvidos (texto curto); a descrição vai cortada. */
const WORKSPACE_TEXT_FIELDS = [
  'name', 'title', 'company', 'email', 'phone', 'document', 'cnpj', 'cpf', 'sku', 'number', 'supplier',
  'direction', 'bankAccountId', 'costCenterId', 'ownerId', 'businessUnitId',
] as const;

export class PostgresSearchRepository implements SearchRepository {
  constructor(private readonly database: DatabaseService) {}

  async search(input: SearchRepositoryInput): Promise<SearchCandidate[]> {
    if (input.types.length === 0) return [];
    const limit = Math.min(Math.max(Math.trunc(input.perTypeLimit), 1) * SEARCH_CANDIDATE_FACTOR, MAX_CANDIDATES_PER_TYPE);

    const result = await this.database.withTenantScope({ tenantId: input.tenantId, companyId: input.companyId }, async (transaction) => {
      // O termo é normalizado UMA vez, pela mesma função da coluna, e entra na consulta como valor:
      // assim o planejador vê um padrão fixo (pode usar o índice trigram) e a função não roda por linha.
      const normalized = await transaction.execute(sql`SELECT dz23_private.search_normalize(${input.term}) AS term`);
      const term = (normalized.rows[0] as { term?: unknown } | undefined)?.term;
      if (typeof term !== 'string' || term === '') return { rows: [] };
      const patterns: SearchPatterns = { term: `%${term}%`, compact: input.compact ? `%${input.compact}%` : null };
      const branches = input.types.map((filter) => branchFor(filter, input, patterns, limit));
      return transaction.execute(sql.join(branches, sql` UNION ALL `));
    });
    return (result.rows as Array<{ type: SearchType; id: string; data: Record<string, unknown> | null; created_by: string | null }>)
      .map((row) => ({ type: row.type, id: row.id, data: row.data ?? {}, createdBy: row.created_by }));
  }
}

/** Padrões do LIKE já prontos: termo normalizado pelo banco (curingas escapados) e forma compacta. */
type SearchPatterns = { term: string; compact: string | null };

function matches(column: SQL, patterns: SearchPatterns): SQL {
  return patterns.compact
    ? sql`(${column} LIKE ${patterns.term} OR ${column} LIKE ${patterns.compact})`
    : sql`${column} LIKE ${patterns.term}`;
}

function branchFor(filter: SearchTypeFilter, input: SearchRepositoryInput, patterns: SearchPatterns, limit: number): SQL {
  if (filter.type === 'fiscal_document') return fiscalBranch(filter, input, patterns, limit);
  if (filter.type === 'conversation') return conversationBranch(filter, input, patterns, limit);
  return workspaceBranch(filter, input, patterns, limit);
}

function workspaceBranch(filter: SearchTypeFilter, input: SearchRepositoryInput, patterns: SearchPatterns, limit: number): SQL {
  const resource = WORKSPACE_RESOURCE[filter.type];
  if (!resource) throw new Error(`SEARCH_TYPE_UNMAPPED: ${filter.type}`);
  const conditions: SQL[] = [
    sql`r.tenant_id = ${input.tenantId}`,
    sql`r.company_id = ${input.companyId}`,
    sql`r.resource = ${resource}`,
    sql`r.deleted_at IS NULL`,
    matches(sql`r.search_text`, patterns),
  ];
  if (filter.ownerId !== undefined) {
    conditions.push(sql`(r.data->>'ownerId') = ${filter.ownerId}`);
  }
  if (filter.bankAccountIds !== undefined) {
    conditions.push(sql`(r.data->>'bankAccountId') = ANY(${textArray(filter.bankAccountIds)})`);
  }
  if (filter.costCenterIds !== undefined) {
    conditions.push(sql`(r.data->>'costCenterId') = ANY(${textArray(filter.costCenterIds)})`);
  }
  if (filter.businessUnitIds !== undefined) {
    conditions.push(filter.businessUnitIds.length > 0
      ? sql`((r.data->>'businessUnitId') IS NULL OR (r.data->>'businessUnitId') = ANY(${textArray(filter.businessUnitIds)}))`
      : sql`(r.data->>'businessUnitId') IS NULL`);
  }
  const fields = sql.join(WORKSPACE_TEXT_FIELDS.map((field) => sql`${field}::text, r.data->>${field}`), sql`, `);
  return sql`(SELECT ${filter.type}::text AS type, r.id::text AS id,
      jsonb_build_object(${fields}, 'description', left(r.data->>'description', 160), '__demo', r.data->'__demo') AS data,
      r.created_by AS created_by
    FROM public.workspace_records r
    WHERE ${sql.join(conditions, sql` AND `)}
    ORDER BY r.updated_at DESC, r.id
    LIMIT ${limit})`;
}

function fiscalBranch(filter: SearchTypeFilter, input: SearchRepositoryInput, patterns: SearchPatterns, limit: number): SQL {
  const conditions: SQL[] = [
    sql`f.tenant_id::text = ${input.tenantId}`,
    sql`f.company_id::text = ${input.companyId}`,
    matches(sql`f.search_text`, patterns),
  ];
  if (filter.ownerId !== undefined) conditions.push(sql`f.created_by = ${filter.ownerId}`);
  return sql`(SELECT 'fiscal_document'::text AS type, f.id::text AS id,
      jsonb_build_object(
        'number', f.provider_response->>'numero',
        'key', COALESCE(f.provider_response->>'chave_nfe', f.provider_response->>'chave_nfce', f.provider_response->>'chave'),
        'reference', f.reference,
        'documentType', f.type,
        'recipient', f.provider_response->>'nome_destinatario',
        'ownerId', f.created_by) AS data,
      f.created_by AS created_by
    FROM public.fiscal_documents f
    WHERE ${sql.join(conditions, sql` AND `)}
    ORDER BY f.updated_at DESC, f.id
    LIMIT ${limit})`;
}

function conversationBranch(filter: SearchTypeFilter, input: SearchRepositoryInput, patterns: SearchPatterns, limit: number): SQL {
  const conditions: SQL[] = [
    sql`v.tenant_id = ${input.tenantId}`,
    sql`v.company_id = ${input.companyId}`,
    matches(sql`v.search_text`, patterns),
  ];
  if (filter.ownerId !== undefined) conditions.push(sql`v.assignee_actor_id = ${filter.ownerId}`);
  return sql`(SELECT 'conversation'::text AS type, v.id::text AS id,
      jsonb_build_object('name', v.customer_name, 'phone', contact.phone, 'status', v.status, 'ownerId', v.assignee_actor_id) AS data,
      NULL::text AS created_by
    FROM public.inbox_conversations v
    LEFT JOIN public.inbox_contacts contact
      ON contact.tenant_id = v.tenant_id AND contact.company_id = v.company_id AND contact.id = v.contact_id
    WHERE ${sql.join(conditions, sql` AND `)}
    ORDER BY v.updated_at DESC, v.id
    LIMIT ${limit})`;
}

function textArray(values: readonly string[]): SQL {
  return sql`${`{${values.map(arrayElement).join(',')}}`}::text[]`;
}

/** Elemento de literal de array do Postgres, sempre entre aspas (vírgula, chave e aspas escapadas). */
function arrayElement(value: string): string {
  return `"${value.replace(/[\\"]/gu, '\\$&')}"`;
}
