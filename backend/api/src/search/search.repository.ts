import { sql } from 'drizzle-orm';

import { postgresCompanyBlindCounts } from '../inventory/counts/blind-counts.repository.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService } from '../database/index.js';
import type { BlindCount } from '../inventory/counts/blind-counts.repository.js';
import type { PartyDocumentSearchPolicy, PartyEditReach } from '../parties/index.js';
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
  /**
   * F3-C4 (títulos): direções que o perfil vê, cada uma com o dono quando é "só os seus" (o título aparece
   * se o documento ou alguma parcela é dele) — a regra da API de títulos (B5). Lista vazia: nenhum.
   * F3-FIX5: `costCenterIds` POR DIREÇÃO: só títulos daquela direção cujo rateio está TODO nesses centros
   * (escopo de centro; rateio sem centro fica de fora; lista vazia: nenhum). Ausente = todos os centros.
   */
  financeDirections?: Array<{ direction: 'receber' | 'pagar'; ownerId?: string; costCenterIds?: string[] }>;
  /** Unidades de negócio do usuário (tarefas e compras), como na listagem de registros. */
  businessUnitIds?: string[];
  /**
   * F2-I1 (cliente e fornecedor): onde o CPF pode casar — o mesmo critério da lista de pessoas
   * (F2-FIX2): quem não edita a pessoa não a acha pelo CPF (a máscara não vira oráculo).
   */
  documentSearch?: PartyDocumentSearchPolicy;
  /**
   * F5-H3 (produto): pede o saldo em mãos (milésimos) somado nos depósitos que a pessoa enxerga. Ausente = o servidor não manda saldo
   * (quem não vê o estoque da empresa nunca o recebe). `allUnits` (só o dono) soma todos os depósitos; senão, os sem unidade e os das
   * unidades da lista (lista vazia = só os depósitos sem unidade, nunca "sem filtro").
   */
  stock?: { allUnits: boolean; businessUnitIds: string[] };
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

/**
 * FIX-O15A (R4-M-01): porta das contagens CEGAS ativas (aberta, contando, em revisão) de TODOS os depósitos da empresa. A busca
 * soma o saldo de vários depósitos, então a contagem em qualquer um deles esconde o saldo da empresa do produto para quem não
 * aprova inventário. Postgres: `postgresCompanyBlindCounts` (RLS do dz23_app; só leitura).
 */
export interface SearchBlindCountsPort {
  companyBlindCounts(scope: { tenantId: string; companyId: string }): Promise<BlindCount[]>;
}

/** Folga de candidatos por tipo: o serviço ainda filtra por acesso antes de cortar em perTypeLimit. */
export const SEARCH_CANDIDATE_FACTOR = 4;
const MAX_CANDIDATES_PER_TYPE = 50;

/**
 * Recurso de workspace_records de cada tipo que ainda mora ali. F2-I1: cliente, fornecedor, produto,
 * venda, contrato e oportunidade saíram (domínio novo: parties, catalog_items, sales_documents,
 * sales_contracts e crm_opportunities); nenhum deles lê contacts, products, deals ou contracts.
 * F3-C4: o título (tipo `finance`) saiu também: lê `fin_documents` (razão), nunca o JSON antigo.
 */
const WORKSPACE_RESOURCE: Readonly<Partial<Record<SearchType, string>>> = Object.freeze({
  // FIX-O7 (P-a): a compra saiu também: lê o pedido de compra da F5 (`purchase_orders`), não o registro antigo.
  document: 'documents',
  task: 'tasks',
});

/** Campos de data devolvidos (texto curto); a descrição vai cortada. */
const WORKSPACE_TEXT_FIELDS = [
  'name', 'title', 'company', 'email', 'phone', 'document', 'cnpj', 'cpf', 'sku', 'number', 'supplier',
  'direction', 'bankAccountId', 'costCenterId', 'ownerId', 'businessUnitId',
] as const;

export class PostgresSearchRepository implements SearchRepository, SearchBlindCountsPort {
  constructor(private readonly database: DatabaseService) {}

  /** FIX-O15A (R4-M-01): contagens cegas ativas da empresa, numa transação curta sob a RLS dela. */
  async companyBlindCounts(scope: { tenantId: string; companyId: string }): Promise<BlindCount[]> {
    return this.database.withTenantScope({ tenantId: scope.tenantId, companyId: scope.companyId }, (transaction) => postgresCompanyBlindCounts(transaction, scope));
  }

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
      return transaction.execute(buildSearchQuery(input, patterns, limit));
    });
    return (result.rows as Array<{ type: SearchType; id: string; data: Record<string, unknown> | null; created_by: string | null }>)
      .map((row) => ({ type: row.type, id: row.id, data: row.data ?? {}, createdBy: row.created_by }));
  }
}

/** Padrões do LIKE já prontos: termo normalizado pelo banco (curingas escapados) e forma compacta. */
export type SearchPatterns = { term: string; compact: string | null };

/** A consulta inteira: um ramo por tipo pedido, unidos (cada ramo já com o seu LIMIT). */
export function buildSearchQuery(input: SearchRepositoryInput, patterns: SearchPatterns, limit: number): SQL {
  return sql.join(input.types.map((filter) => branchFor(filter, input, patterns, limit)), sql` UNION ALL `);
}

function matches(column: SQL, patterns: SearchPatterns): SQL {
  return patterns.compact
    ? sql`(${column} LIKE ${patterns.term} OR ${column} LIKE ${patterns.compact})`
    : sql`${column} LIKE ${patterns.term}`;
}

function branchFor(filter: SearchTypeFilter, input: SearchRepositoryInput, patterns: SearchPatterns, limit: number): SQL {
  switch (filter.type) {
    case 'fiscal_document': return fiscalBranch(filter, input, patterns, limit);
    case 'conversation': return conversationBranch(filter, input, patterns, limit);
    case 'customer':
    case 'supplier': return partyBranch(filter, input, patterns, limit);
    case 'product': return catalogBranch(filter, input, patterns, limit);
    case 'sale': return salesBranch(filter, input, patterns, limit);
    case 'contract': return contractBranch(filter, input, patterns, limit);
    case 'opportunity': return opportunityBranch(filter, input, patterns, limit);
    case 'finance': return financeBranch(filter, input, patterns, limit);
    case 'purchase': return purchaseBranch(filter, input, patterns, limit);
    case 'service_order': return serviceOrderBranch(filter, input, patterns, limit);
    default: return workspaceBranch(filter, input, patterns, limit);
  }
}

/* ------------------------------------------------------------------------------------------------
 * F2-I1: domínio novo. Cada ramo lê a tabela própria (RLS por empresa + filtro explícito), sem
 * apagados, com o dono (`owner_id`) para o acesso por registro e `is_demo` como `__demo`.
 * ---------------------------------------------------------------------------------------------- */

/**
 * Pessoas por papel: cliente = `customer`; fornecedor = `supplier` ou `carrier` (os dois são do
 * recurso `suppliers`). Pessoa anonimizada (LGPD) não devolve contato nem documento (já apagados
 * pela H3; aqui de novo, falha fechada) e o texto de busca dela só tem o nome anonimizado.
 */
function partyBranch(filter: SearchTypeFilter, input: SearchRepositoryInput, patterns: SearchPatterns, limit: number): SQL {
  const conditions: SQL[] = [
    sql`p.tenant_id = ${input.tenantId}`,
    sql`p.company_id = ${input.companyId}`,
    sql`p.deleted_at IS NULL`,
    filter.type === 'customer' ? sql`'customer' = ANY(p.roles)` : sql`p.roles && ARRAY['supplier', 'carrier']::text[]`,
    matches(sql`p.search_text`, patterns),
  ];
  if (filter.documentSearch !== undefined) {
    conditions.push(sql`(${partyDocumentAllowed(filter.documentSearch)} OR ${matches(PARTY_TEXT_WITHOUT_DOCUMENT, patterns)})`);
  }
  if (filter.ownerId !== undefined) conditions.push(sql`p.owner_id = ${filter.ownerId}`);
  const personal = (column: SQL) => sql`CASE WHEN p.anonymized_at IS NULL THEN ${column} END`;
  return sql`(SELECT ${filter.type}::text AS type, p.id::text AS id,
      jsonb_build_object(
        'name', p.name,
        'tradeName', ${personal(sql`p.trade_name`)},
        'email', ${personal(sql`p.email`)},
        'phone', ${personal(sql`COALESCE(p.mobile, p.phone)`)},
        'documentKind', ${personal(sql`p.document_kind`)},
        'documentValue', ${personal(sql`p.document_value`)},
        'roles', to_jsonb(p.roles),
        'ownerId', p.owner_id,
        '__demo', p.is_demo) AS data,
      p.created_by AS created_by
    FROM public.parties p
    WHERE ${sql.join(conditions, sql` AND `)}
    ORDER BY p.updated_at DESC, p.id
    LIMIT ${limit})`;
}

/** Mesmo `documentSearchAllowedSql` da lista de pessoas (F2-FIX2), sobre o apelido `p`. */
function partyDocumentAllowed(policy: PartyDocumentSearchPolicy): SQL {
  const reach = (value: PartyEditReach): SQL => (value === 'all' ? sql`true` : value === 'own' ? sql`p.owner_id = ${policy.actorId}` : sql`false`);
  return sql`(p.document_kind IS DISTINCT FROM 'cpf' OR (
    pg_catalog.cardinality(p.roles) > 0
    AND (NOT ('customer' = ANY(p.roles)) OR ${reach(policy.customers)})
    AND (NOT (p.roles && ARRAY['supplier', 'carrier']::text[]) OR ${reach(policy.suppliers)})
  ))`;
}

/** Texto de busca da pessoa SEM o documento (a mesma regra de dz23_private.party_search_text). */
const PARTY_TEXT_WITHOUT_DOCUMENT = sql`pg_catalog.left(pg_catalog.concat_ws(' ',
  NULLIF(dz23_private.search_normalize(pg_catalog.concat_ws(' ', p.name, p.trade_name, p.email, p.phone, p.mobile)), ''),
  NULLIF(dz23_private.search_compact(p.phone), ''),
  NULLIF(dz23_private.search_compact(p.mobile), '')), 4000)`;

function catalogBranch(filter: SearchTypeFilter, input: SearchRepositoryInput, patterns: SearchPatterns, limit: number): SQL {
  const conditions: SQL[] = [
    sql`i.tenant_id = ${input.tenantId}`,
    sql`i.company_id = ${input.companyId}`,
    sql`i.deleted_at IS NULL`,
    matches(sql`i.search_text`, patterns),
  ];
  if (filter.ownerId !== undefined) conditions.push(sql`i.owner_id = ${filter.ownerId}`);
  const stock = filter.stock === undefined ? sql`` : sql`, 'onHandMilli', ${stockOnHand(filter.stock)}`;
  return sql`(SELECT 'product'::text AS type, i.id::text AS id,
      jsonb_build_object('name', i.name, 'sku', i.sku, 'itemType', i.type, 'ownerId', i.owner_id, '__demo', i.is_demo${stock}) AS data,
      i.created_by AS created_by
    FROM public.catalog_items i
    WHERE ${sql.join(conditions, sql` AND `)}
    ORDER BY i.updated_at DESC, i.id
    LIMIT ${limit})`;
}

/**
 * F5-H3: saldo em mãos do produto (milésimos inteiros, `numeric(15,3) × 1000` sem passar por ponto flutuante) somado nos depósitos que a
 * pessoa enxerga: todos (só o dono), ou os sem unidade e os das unidades da lista (lista vazia = só os sem unidade). Serviço não tem
 * saldo (NULL). RLS dos saldos é só da empresa; o recorte de unidade é este.
 */
function stockOnHand(stock: NonNullable<SearchTypeFilter['stock']>): SQL {
  const units = stock.allUnits
    ? sql``
    : stock.businessUnitIds.length > 0
      ? sql` AND (l.business_unit_id IS NULL OR l.business_unit_id::text = ANY(${textArray(stock.businessUnitIds)}))`
      : sql` AND l.business_unit_id IS NULL`;
  return sql`CASE WHEN i.type = 'servico' THEN NULL ELSE COALESCE((SELECT pg_catalog.sum((b.on_hand * 1000)::bigint)::bigint
      FROM public.inventory_location_balances b
      JOIN public.inventory_locations l ON l.tenant_id = b.tenant_id AND l.company_id = b.company_id AND l.id = b.location_id
      WHERE b.tenant_id = i.tenant_id AND b.company_id = i.company_id AND b.product_id = i.id${units}), 0) END`;
}

/**
 * Documento de venda e contrato de pessoa anonimizada: além do texto de busca gravado, a linha
 * precisa casar só com "tipo número nome-atual" — assim nem observação antiga nem um texto de busca
 * ainda não recalculado entregam o nome do titular (LGPD; o nome atual é o anonimizado).
 */
function anonymizedPartySafe(label: SQL, number: SQL, patterns: SearchPatterns): SQL {
  return sql`(pp.anonymized_at IS NULL OR ${matches(sql`dz23_private.search_normalize(pg_catalog.concat_ws(' ', ${label}, ${number}::text, pp.name))`, patterns)})`;
}

const SALES_KIND_LABEL = sql`CASE d.kind WHEN 'orcamento' THEN 'orçamento' WHEN 'pedido' THEN 'pedido' ELSE 'venda' END`;

function salesBranch(filter: SearchTypeFilter, input: SearchRepositoryInput, patterns: SearchPatterns, limit: number): SQL {
  const conditions: SQL[] = [
    sql`d.tenant_id = ${input.tenantId}`,
    sql`d.company_id = ${input.companyId}`,
    sql`d.deleted_at IS NULL`,
    matches(sql`d.search_text`, patterns),
    anonymizedPartySafe(SALES_KIND_LABEL, sql`d.number`, patterns),
  ];
  if (filter.ownerId !== undefined) conditions.push(sql`d.owner_id = ${filter.ownerId}`);
  return sql`(SELECT 'sale'::text AS type, d.id::text AS id,
      jsonb_build_object('kind', d.kind, 'number', d.number, 'status', d.status, 'partyName', pp.name,
        'ownerId', d.owner_id, '__demo', d.is_demo) AS data,
      d.created_by AS created_by
    FROM public.sales_documents d
    LEFT JOIN public.parties pp ON pp.tenant_id = d.tenant_id AND pp.company_id = d.company_id AND pp.id = d.party_id
    WHERE ${sql.join(conditions, sql` AND `)}
    ORDER BY d.updated_at DESC, d.id
    LIMIT ${limit})`;
}

function contractBranch(filter: SearchTypeFilter, input: SearchRepositoryInput, patterns: SearchPatterns, limit: number): SQL {
  const conditions: SQL[] = [
    sql`k.tenant_id = ${input.tenantId}`,
    sql`k.company_id = ${input.companyId}`,
    sql`k.deleted_at IS NULL`,
    matches(sql`k.search_text`, patterns),
    anonymizedPartySafe(sql`'contrato'`, sql`k.number`, patterns),
  ];
  if (filter.ownerId !== undefined) conditions.push(sql`k.owner_id = ${filter.ownerId}`);
  return sql`(SELECT 'contract'::text AS type, k.id::text AS id,
      jsonb_build_object('number', k.number, 'status', k.status, 'partyName', pp.name, 'ownerId', k.owner_id) AS data,
      k.created_by AS created_by
    FROM public.sales_contracts k
    LEFT JOIN public.parties pp ON pp.tenant_id = k.tenant_id AND pp.company_id = k.company_id AND pp.id = k.party_id
    WHERE ${sql.join(conditions, sql` AND `)}
    ORDER BY k.updated_at DESC, k.id
    LIMIT ${limit})`;
}

/** Oportunidade do funil (recurso `sales`): título, pessoa (nome atual) e contato só de quem não foi anonimizado. */
function opportunityBranch(filter: SearchTypeFilter, input: SearchRepositoryInput, patterns: SearchPatterns, limit: number): SQL {
  const conditions: SQL[] = [
    sql`o.tenant_id = ${input.tenantId}`,
    sql`o.company_id = ${input.companyId}`,
    sql`o.deleted_at IS NULL`,
    matches(sql`o.search_text`, patterns),
  ];
  if (filter.ownerId !== undefined) conditions.push(sql`o.owner_id = ${filter.ownerId}`);
  return sql`(SELECT 'opportunity'::text AS type, o.id::text AS id,
      jsonb_build_object('title', o.title, 'partyName', pp.name,
        'contactName', CASE WHEN pp.anonymized_at IS NULL THEN o.contact_name END,
        'status', o.status, 'ownerId', o.owner_id, '__demo', o.is_demo) AS data,
      o.created_by AS created_by
    FROM public.crm_opportunities o
    LEFT JOIN public.parties pp ON pp.tenant_id = o.tenant_id AND pp.company_id = o.company_id AND pp.id = o.party_id
    WHERE ${sql.join(conditions, sql` AND `)}
    ORDER BY o.updated_at DESC, o.id
    LIMIT ${limit})`;
}

/**
 * F3-C4: título do financeiro (documento do razão, `fin_documents`): descrição e número no texto de busca.
 * Estreita pela regra da API de títulos (B5): direções que o perfil vê, "só os seus" (o documento ou alguma
 * parcela é do ator) e escopo de centro (TODO o rateio no escopo; sem centro = fora). A conta bancária não
 * esconde o título (só some do detalhe), como na B5. O serviço confere de novo, título a título.
 */
function financeBranch(filter: SearchTypeFilter, input: SearchRepositoryInput, patterns: SearchPatterns, limit: number): SQL {
  const directions = filter.financeDirections ?? [];
  if (directions.length === 0) return emptyBranch(filter.type);
  const conditions: SQL[] = [
    sql`d.tenant_id = ${input.tenantId}`,
    sql`d.company_id = ${input.companyId}`,
    matches(sql`d.search_text`, patterns),
    sql`(${sql.join(directions.map((entry) => {
      const parts: SQL[] = [sql`d.direction = ${entry.direction}`];
      if (entry.ownerId !== undefined) {
        parts.push(sql`(d.owner_id = ${entry.ownerId} OR EXISTS (SELECT 1 FROM public.fin_installments AS oi
          WHERE oi.tenant_id = d.tenant_id AND oi.company_id = d.company_id AND oi.document_id = d.id AND oi.owner_id = ${entry.ownerId}))`);
      }
      if (entry.costCenterIds !== undefined) {
        parts.push(sql`NOT EXISTS (SELECT 1 FROM public.fin_allocations AS ca
          WHERE ca.tenant_id = d.tenant_id AND ca.company_id = d.company_id AND ca.document_id = d.id
            AND (ca.cost_center_id IS NULL OR NOT (ca.cost_center_id::text = ANY(${textArray(entry.costCenterIds.map((id) => id.toLowerCase()))}))))`);
      }
      return sql`(${sql.join(parts, sql` AND `)})`;
    }), sql` OR `)})`,
  ];
  return sql`(SELECT 'finance'::text AS type, d.id::text AS id,
      jsonb_build_object(
        'description', d.description,
        'documentNumber', d.document_number,
        'direction', d.direction,
        'status', d.status,
        'partyName', pp.name,
        'ownerId', d.owner_id,
        'installmentOwnerIds', to_jsonb(ARRAY(SELECT DISTINCT oi.owner_id FROM public.fin_installments AS oi
          WHERE oi.tenant_id = d.tenant_id AND oi.company_id = d.company_id AND oi.document_id = d.id ORDER BY 1)),
        'costCenterIds', to_jsonb(ARRAY(SELECT DISTINCT ca.cost_center_id::text FROM public.fin_allocations AS ca
          WHERE ca.tenant_id = d.tenant_id AND ca.company_id = d.company_id AND ca.document_id = d.id AND ca.cost_center_id IS NOT NULL ORDER BY 1)),
        'allocationWithoutCenter', EXISTS (SELECT 1 FROM public.fin_allocations AS ca
          WHERE ca.tenant_id = d.tenant_id AND ca.company_id = d.company_id AND ca.document_id = d.id AND ca.cost_center_id IS NULL)) AS data,
      d.created_by AS created_by
    FROM public.fin_documents d
    LEFT JOIN public.parties pp ON pp.tenant_id = d.tenant_id AND pp.company_id = d.company_id AND pp.id = d.party_id
    WHERE ${sql.join(conditions, sql` AND `)}
    ORDER BY d.updated_at DESC, d.id
    LIMIT ${limit})`;
}

/**
 * FIX-O7 (P-a): pedido de compra da F5 (`purchase_orders`), pelo número ("PC-000012", também sem o hífen) e pelo nome do
 * fornecedor (nome fantasia só de pessoa não anonimizada). Dono = quem criou (`created_by`, a regra da lista de pedidos);
 * unidade: ausente = todas (só o dono); lista = o pedido sem unidade e o das unidades; lista vazia = só o sem unidade.
 */
const PURCHASE_TEXT = sql`pg_catalog.concat_ws(' ',
  dz23_private.search_normalize(pg_catalog.concat_ws(' ', o.number, pp.name, CASE WHEN pp.anonymized_at IS NULL THEN pp.trade_name END)),
  dz23_private.search_compact(o.number))`;

function purchaseBranch(filter: SearchTypeFilter, input: SearchRepositoryInput, patterns: SearchPatterns, limit: number): SQL {
  const conditions: SQL[] = [
    sql`o.tenant_id = ${input.tenantId}`,
    sql`o.company_id = ${input.companyId}`,
    matches(PURCHASE_TEXT, patterns),
  ];
  if (filter.ownerId !== undefined) conditions.push(sql`o.created_by = ${filter.ownerId}`);
  if (filter.businessUnitIds !== undefined) {
    conditions.push(filter.businessUnitIds.length > 0
      ? sql`(o.business_unit_id IS NULL OR o.business_unit_id::text = ANY(${textArray(filter.businessUnitIds)}))`
      : sql`o.business_unit_id IS NULL`);
  }
  return sql`(SELECT 'purchase'::text AS type, o.id::text AS id,
      jsonb_build_object('number', o.number, 'supplier', pp.name, 'status', o.status, 'ownerId', o.created_by,
        'businessUnitId', o.business_unit_id::text) AS data,
      o.created_by AS created_by
    FROM public.purchase_orders o
    LEFT JOIN public.parties pp ON pp.tenant_id = o.tenant_id AND pp.company_id = o.company_id AND pp.id = o.supplier_party_id
    WHERE ${sql.join(conditions, sql` AND `)}
    ORDER BY o.updated_at DESC, o.id
    LIMIT ${limit})`;
}

/**
 * F5-H3: ordem de serviço (`service_orders`), pelo número ("OS-000012", também sem o hífen) e pelo nome do cliente (nome fantasia só de
 * pessoa não anonimizada; cliente anonimizado só casa pelo nome atual, o anonimizado). "Só os seus" = a OS em que a pessoa é técnica
 * ou vendedora (a regra da lista de OS); unidade: ausente = todas (só o dono); lista = a OS sem unidade e a das unidades; lista vazia =
 * só a sem unidade. Os campos devolvidos são só os que o título e o acesso usam.
 */
const SERVICE_ORDER_TEXT = sql`pg_catalog.concat_ws(' ',
  dz23_private.search_normalize(pg_catalog.concat_ws(' ', o.number, pp.name, CASE WHEN pp.anonymized_at IS NULL THEN pp.trade_name END)),
  dz23_private.search_compact(o.number))`;

function serviceOrderBranch(filter: SearchTypeFilter, input: SearchRepositoryInput, patterns: SearchPatterns, limit: number): SQL {
  const conditions: SQL[] = [
    sql`o.tenant_id = ${input.tenantId}`,
    sql`o.company_id = ${input.companyId}`,
    matches(SERVICE_ORDER_TEXT, patterns),
  ];
  if (filter.ownerId !== undefined) conditions.push(sql`(o.technician_member_id = ${filter.ownerId} OR o.vendor_member_id = ${filter.ownerId})`);
  if (filter.businessUnitIds !== undefined) {
    conditions.push(filter.businessUnitIds.length > 0
      ? sql`(o.business_unit_id IS NULL OR o.business_unit_id::text = ANY(${textArray(filter.businessUnitIds)}))`
      : sql`o.business_unit_id IS NULL`);
  }
  // Para o acesso por registro: com "só os seus" o dono é a própria pessoa (o filtro do banco já garantiu); senão, o técnico (sem efeito).
  const owner = filter.ownerId !== undefined ? sql`${filter.ownerId}::text` : sql`COALESCE(o.technician_member_id, o.vendor_member_id)`;
  return sql`(SELECT 'service_order'::text AS type, o.id::text AS id,
      jsonb_build_object('number', o.number, 'partyName', pp.name, 'status', o.status, 'ownerId', ${owner},
        'businessUnitId', o.business_unit_id::text) AS data,
      o.created_by AS created_by
    FROM public.service_orders o
    LEFT JOIN public.parties pp ON pp.tenant_id = o.tenant_id AND pp.company_id = o.company_id AND pp.id = o.customer_party_id
    WHERE ${sql.join(conditions, sql` AND `)}
    ORDER BY o.updated_at DESC, o.id
    LIMIT ${limit})`;
}

/** Ramo sem linha (mesmas colunas), para o tipo que o perfil não alcança. */
function emptyBranch(type: SearchType): SQL {
  return sql`(SELECT ${type}::text AS type, NULL::text AS id, NULL::jsonb AS data, NULL::text AS created_by WHERE FALSE)`;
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

/**
 * F4-PEND-SRV (item 4, I7): número, série e chave da nota v2 ficam em colunas próprias (o `search_text` antigo só lê a
 * referência e o `provider_response` da v1); a chave casa inteira ou por um pedaço (os últimos dígitos). A mesma expressão
 * tem índice trigrama (migração 20261210001381): só índice, nenhuma linha da nota (imutável) é reescrita.
 */
const FISCAL_PROOF_TEXT = sql`pg_catalog.lower(COALESCE(f.number, '') || ' ' || COALESCE(f.series, '') || ' ' || COALESCE(f.access_key, ''))`;
/** Dono da nota para "só os seus": o da operação de origem (v2, como a lista de notas) ou quem emitiu (v1). */
const FISCAL_OWNER = sql`COALESCE(f.origin_owner_id, f.created_by)`;

function fiscalBranch(filter: SearchTypeFilter, input: SearchRepositoryInput, patterns: SearchPatterns, limit: number): SQL {
  // Cliente da nota só pelo NOME, vivo e não anonimizado (LGPD), como a busca da lista de notas (F4-SRV-TELAS).
  const byRecipient = sql`f.recipient_party_id IN (SELECT p.id FROM public.parties AS p
      WHERE p.tenant_id = ${input.tenantId} AND p.company_id = ${input.companyId} AND p.deleted_at IS NULL AND p.anonymized_at IS NULL
        AND p.search_text LIKE ${patterns.term}
        AND dz23_private.search_normalize(pg_catalog.concat_ws(' ', p.name, p.trade_name)) LIKE ${patterns.term})`;
  const conditions: SQL[] = [
    sql`f.tenant_id::text = ${input.tenantId}`,
    sql`f.company_id::text = ${input.companyId}`,
    sql`(${matches(sql`f.search_text`, patterns)} OR ${matches(FISCAL_PROOF_TEXT, patterns)} OR ${byRecipient})`,
  ];
  if (filter.ownerId !== undefined) conditions.push(sql`${FISCAL_OWNER} = ${filter.ownerId}`);
  return sql`(SELECT 'fiscal_document'::text AS type, f.id::text AS id,
      jsonb_build_object(
        'number', COALESCE(f.number, f.provider_response->>'numero'),
        'series', COALESCE(f.series, f.provider_response->>'serie'),
        'key', COALESCE(f.access_key, f.provider_response->>'chave_nfe', f.provider_response->>'chave_nfce', f.provider_response->>'chave'),
        'reference', f.reference,
        'documentType', f.type,
        'modelVersion', f.model_version,
        'recipient', COALESCE(CASE WHEN pp.anonymized_at IS NULL AND pp.deleted_at IS NULL THEN pp.name END, f.provider_response->>'nome_destinatario'),
        'ownerId', ${FISCAL_OWNER}) AS data,
      f.created_by AS created_by
    FROM public.fiscal_documents f
    LEFT JOIN public.parties pp ON pp.tenant_id = f.tenant_id::text AND pp.company_id = f.company_id::text AND pp.id = f.recipient_party_id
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
