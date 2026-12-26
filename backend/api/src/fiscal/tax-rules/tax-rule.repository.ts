/**
 * F4-C1 (ADR-0004 §2.1–§2.3; migração 20261210000400_f4_regras_e_calculos.sql): leitura das regras tributárias e
 * gravação de versão nova das regras da empresa.
 *
 * - `public.fiscal_tax_rules`: catálogo nacional/UF/município, sem inquilino; o app só lê (dentro de uma transação
 *   com escopo de inquilino); quem escreve é o migrador (`importar-regras-fiscais.ts`).
 * - `public.fiscal_company_tax_rules`: empresa/estabelecimento, RLS por empresa; o app grava com `fiscal_setup.edit`
 *   (a rota e a auditoria `fiscal_rule.*` na mesma transação são de quem chama: C2/I5).
 *
 * Correção = versão nova, sempre NESTA ordem e na MESMA transação (achado BAIXO da auditoria da onda 0):
 *   1. trava e fecha a versão corrente (`UPDATE … SET superseded_at`; o gatilho grava o instante da transação);
 *   2. insere a versão seguinte (o gatilho grava `recorded_at` com o mesmo instante e exige a anterior fechada nesta
 *      transação). Os intervalos de conhecimento `[T1, T)` e `[T, ∞)` não se sobrepõem: a exclusão não estoura.
 * Inserir antes de fechar estoura a exclusão (e o gatilho recusa versão > 1 sem a anterior fechada).
 *
 * Este arquivo não lê relógio: o instante vem do banco (gatilho) e a consulta recebe `knownAt`.
 */

import { sql } from 'drizzle-orm';

import { instantKey, normalizeRuleContent } from './tax-rule.model.js';
import { assertIcmsBaseChoice, assertTaxNotEnded } from './tax-rule.resolver.js';
import { TaxRuleError } from './tax-rule.types.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { TaxRuleContent } from './tax-rule.model.js';
import type { TaxKind, TaxRule, TaxRuleResolverScope, TaxRuleScope, TaxRuleSource } from './tax-rule.types.js';

export interface TaxRuleCandidateQuery {
  taxKind: TaxKind;
  factDate: string;
  knownAt: Date;
}

export interface TaxRuleRepository {
  /**
   * Regras do imposto com vigência na data do fato e conhecidas no instante `knownAt`, de todos os escopos que podem
   * valer para a empresa e o estabelecimento (o resolvedor escolhe).
   */
  findCandidates(scope: TaxRuleResolverScope, query: TaxRuleCandidateQuery): Promise<TaxRule[]>;
}

type Executor = { execute(query: SQL): Promise<{ rows: unknown[] }> };

export type RuleRow = {
  rule_id: string; version: number; tax_kind: TaxKind; scope_kind: TaxRuleScope['kind']; scope_uf: string | null; scope_city_ibge: string | null;
  company_id: string | null; establishment_id: string | null; match: Record<string, unknown>; rate_ppm: number | null; base_reduction_ppm: number;
  mva_ppm: number | null; cst: string | null; csosn: string | null; cst_ibs_cbs: string | null; valid_from: string; valid_to: string | null;
  recorded_at: string; superseded_at: string | null; source_status: TaxRuleSource['status']; source_act: string; source_url: string | null;
  source_article: string | null; source_published_on: string | null; source_captured_on: string; source_document_sha256: string | null;
  validated_by: string | null; scenarios: string[]; notes: string | null;
};

/** Instante com microssegundo, em UTC (`AAAA-MM-DDTHH:MM:SS.ffffffZ`): forma comparável com `instantKey`. */
const instantText = (column: SQL) => sql`pg_catalog.to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export const CATALOG_COLUMNS = sql`r.rule_id, r.version, r.tax_kind, r.scope_kind, r.scope_uf, r.scope_city_ibge, NULL::text AS company_id,
  NULL::text AS establishment_id, r.match, r.rate_ppm, r.base_reduction_ppm, r.mva_ppm, r.cst, r.csosn, r.cst_ibs_cbs,
  r.valid_from::text AS valid_from, r.valid_to::text AS valid_to, ${instantText(sql`r.recorded_at`)} AS recorded_at,
  ${instantText(sql`r.superseded_at`)} AS superseded_at, r.source_status, r.source_act, r.source_url, r.source_article,
  r.source_published_on::text AS source_published_on, r.source_captured_on::text AS source_captured_on, r.source_document_sha256,
  r.validated_by, r.scenarios, r.notes`;

export const COMPANY_COLUMNS = sql`c.rule_id::text AS rule_id, c.version, c.tax_kind, c.scope_kind, NULL::text AS scope_uf, NULL::text AS scope_city_ibge,
  c.company_id, c.establishment_id::text AS establishment_id, c.match, c.rate_ppm, c.base_reduction_ppm, c.mva_ppm, c.cst, c.csosn,
  c.cst_ibs_cbs, c.valid_from::text AS valid_from, c.valid_to::text AS valid_to, ${instantText(sql`c.recorded_at`)} AS recorded_at,
  ${instantText(sql`c.superseded_at`)} AS superseded_at, c.source_status, c.source_act, c.source_url, c.source_article,
  c.source_published_on::text AS source_published_on, c.source_captured_on::text AS source_captured_on, c.source_document_sha256,
  c.validated_by, c.scenarios, c.notes`;

function scopeOf(row: RuleRow): TaxRuleScope {
  switch (row.scope_kind) {
    case 'nacional': return { kind: 'nacional' };
    case 'uf': return { kind: 'uf', uf: row.scope_uf ?? '' };
    case 'municipio': return { kind: 'municipio', ibge: row.scope_city_ibge ?? '' };
    case 'empresa': return { kind: 'empresa', companyId: row.company_id ?? '' };
    case 'estabelecimento': return { kind: 'estabelecimento', establishmentId: row.establishment_id ?? '' };
  }
}

export function ruleFromRow(row: RuleRow): TaxRule {
  return {
    id: row.rule_id,
    version: Number(row.version),
    taxKind: row.tax_kind,
    scope: scopeOf(row),
    match: row.match as TaxRule['match'],
    ratePpm: row.rate_ppm === null ? null : Number(row.rate_ppm),
    baseReductionPpm: Number(row.base_reduction_ppm),
    mvaPpm: row.mva_ppm === null ? null : Number(row.mva_ppm),
    cst: row.cst,
    csosn: row.csosn,
    cstIbsCbs: row.cst_ibs_cbs,
    validFrom: row.valid_from,
    validTo: row.valid_to,
    recordedAt: row.recorded_at,
    supersededAt: row.superseded_at,
    source: {
      act: row.source_act,
      url: row.source_url ?? '',
      article: row.source_article,
      publishedOn: row.source_published_on,
      capturedOn: row.source_captured_on,
      documentSha256: row.source_document_sha256 ?? '',
      status: row.source_status,
      validatedBy: row.validated_by,
    },
    scenarios: [...(row.scenarios ?? [])],
    notes: row.notes,
  };
}

/** As duas tabelas, já filtradas pelos dois eixos de tempo, na transação de quem chama (escopo da empresa). */
export async function selectTaxRuleCandidates(tx: Executor, scope: TaxRuleResolverScope, query: TaxRuleCandidateQuery): Promise<TaxRule[]> {
  const known = instantKey(query.knownAt);
  const result = await tx.execute(sql`
    SELECT ${CATALOG_COLUMNS}
      FROM public.fiscal_tax_rules AS r
     WHERE r.tax_kind = ${query.taxKind}
       AND r.valid_from <= ${query.factDate}::date AND (r.valid_to IS NULL OR ${query.factDate}::date < r.valid_to)
       AND r.recorded_at <= ${known}::timestamptz AND (r.superseded_at IS NULL OR ${known}::timestamptz < r.superseded_at)
    UNION ALL
    SELECT ${COMPANY_COLUMNS}
      FROM public.fiscal_company_tax_rules AS c
     WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId}
       AND (c.scope_kind = 'empresa' OR c.establishment_id = ${scope.establishmentId}::uuid)
       AND c.tax_kind = ${query.taxKind}
       AND c.valid_from <= ${query.factDate}::date AND (c.valid_to IS NULL OR ${query.factDate}::date < c.valid_to)
       AND c.recorded_at <= ${known}::timestamptz AND (c.superseded_at IS NULL OR ${known}::timestamptz < c.superseded_at)
     ORDER BY rule_id, version`);
  return (result.rows as RuleRow[]).map(ruleFromRow);
}

/** Leitura no Postgres: cada consulta abre a própria transação no escopo da empresa (dz23_app, RLS). */
export class PostgresTaxRuleRepository implements TaxRuleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenantScope'>) {}

  findCandidates(scope: TaxRuleResolverScope, query: TaxRuleCandidateQuery): Promise<TaxRule[]> {
    return this.database.withTenantScope({ tenantId: scope.tenantId, companyId: scope.companyId },
      (tx) => selectTaxRuleCandidates(tx as unknown as Executor, scope, query));
  }
}

/* ------------------------------------------------------------------------------------------------
 * Regras da empresa: versão nova (nunca UPDATE de conteúdo)
 * ---------------------------------------------------------------------------------------------- */

export interface CompanyTaxRuleWrite {
  /** Regra lógica (uuid). Regra nova: um uuid novo e `expectedVersion: null` (vira a versão 1). */
  ruleId: string;
  /** Versão corrente que a pessoa viu: se outra já a fechou, `TAX_RULE_VERSION_CONFLICT`. Ausente = regra nova. */
  expectedVersion: number | null;
  content: unknown;
}

const nullable = (value: string) => (value === '' ? null : value);

/**
 * Grava a versão seguinte de uma regra da empresa na transação de quem chama (já em `withTenantScope`; a auditoria
 * `fiscal_rule.version.create` vai na mesma transação, por quem chama). Ordem fixa: fecha a corrente, depois insere.
 */
export async function recordCompanyTaxRuleVersion(tx: DatabaseTransaction, scope: { tenantId: string; companyId: string },
  write: CompanyTaxRuleWrite, actorId: string): Promise<TaxRule> {
  const executor = tx as unknown as Executor;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(write.ruleId)) throw new TaxRuleError('TAX_RULE_INVALID', 'Id da regra inválido.');
  if (typeof actorId !== 'string' || actorId.trim() === '' || actorId.length > 200) throw new TaxRuleError('TAX_RULE_INVALID', 'Autor ausente.');
  const content: TaxRuleContent = normalizeRuleContent(write.content, { catalog: false });
  if (content.scope.kind === 'empresa' && content.scope.companyId !== scope.companyId) {
    throw new TaxRuleError('TAX_RULE_INVALID', 'A regra é de outra empresa.');
  }
  const catalogRows = await executor.execute(sql`SELECT ${CATALOG_COLUMNS} FROM public.fiscal_tax_rules AS r
    WHERE r.tax_kind = ${content.taxKind} AND r.superseded_at IS NULL`);
  const catalog = (catalogRows.rows as RuleRow[]).map(ruleFromRow);
  assertTaxNotEnded(content, catalog);
  assertIcmsBaseChoice(content, catalog);
  // FIX-O2: o estabelecimento tem de ser desta empresa. A FK composta do banco já recusa (nada grava), mas o
  // erro tem de ser o de domínio, com a próxima ação, e não o 23503 cru.
  if (content.scope.kind === 'estabelecimento') {
    const owned = await executor.execute(sql`
      SELECT 1 FROM public.company_establishments
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${content.scope.establishmentId}::uuid`);
    if (owned.rows.length === 0) {
      throw new TaxRuleError('TAX_RULE_INVALID', 'O estabelecimento da regra não é desta empresa. Escolha um estabelecimento da empresa e grave de novo.');
    }
  }

  // 1. Trava e fecha a corrente (FOR UPDATE serializa duas correções da mesma regra).
  const current = await executor.execute(sql`
    SELECT version FROM public.fiscal_company_tax_rules
     WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND rule_id = ${write.ruleId}::uuid AND superseded_at IS NULL
     FOR UPDATE`);
  // `version` é integer (o driver já devolve número); Number() deixa a comparação imune a mudança de tipo.
  const currentRow = current.rows[0] as { version?: number | string } | undefined;
  const currentVersion = currentRow?.version === undefined ? undefined : Number(currentRow.version);
  if ((currentVersion ?? null) !== write.expectedVersion) throw new TaxRuleError('TAX_RULE_VERSION_CONFLICT');
  let nextVersion = 1;
  if (currentVersion !== undefined) {
    // O valor é só o pedido de fechar: o gatilho grava o instante da transação (o mesmo do recorded_at da nova).
    await executor.execute(sql`
      UPDATE public.fiscal_company_tax_rules
         SET superseded_at = recorded_at, superseded_by = ${actorId}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND rule_id = ${write.ruleId}::uuid AND version = ${currentVersion}`);
    nextVersion = Number(currentVersion) + 1;
  }

  // 2. Insere a versão seguinte.
  const establishmentId = content.scope.kind === 'estabelecimento' ? content.scope.establishmentId : null;
  const inserted = await executor.execute(sql`
    INSERT INTO public.fiscal_company_tax_rules (tenant_id, company_id, rule_id, version, tax_kind, scope_kind, establishment_id, match,
        rate_ppm, base_reduction_ppm, mva_ppm, cst, csosn, cst_ibs_cbs, valid_from, valid_to, source_status, source_act, source_url,
        source_article, source_published_on, source_captured_on, source_document_sha256, validated_by, scenarios, notes, created_by)
    VALUES (${scope.tenantId}, ${scope.companyId}, ${write.ruleId}::uuid, ${nextVersion}, ${content.taxKind}, ${content.scope.kind},
        ${establishmentId}::uuid, ${JSON.stringify(content.match)}::jsonb, ${content.ratePpm}, ${content.baseReductionPpm}, ${content.mvaPpm},
        ${content.cst}, ${content.csosn}, ${content.cstIbsCbs}, ${content.validFrom}::date, ${content.validTo}::date, ${content.source.status},
        ${content.source.act}, ${nullable(content.source.url)}, ${content.source.article}, ${content.source.publishedOn}::date,
        ${content.source.capturedOn}::date, ${nullable(content.source.documentSha256)}, ${content.source.validatedBy},
        ${sql.raw('ARRAY[')}${sql.join(content.scenarios.map((item) => sql`${item}`), sql`, `)}${sql.raw(']::text[]')}, ${content.notes ?? null},
        ${actorId})
    RETURNING ${sql.raw(COMPANY_RETURNING)}`);
  return ruleFromRow(inserted.rows[0] as RuleRow);
}

const COMPANY_RETURNING = `rule_id::text AS rule_id, version, tax_kind, scope_kind, NULL::text AS scope_uf, NULL::text AS scope_city_ibge, company_id,
  establishment_id::text AS establishment_id, match, rate_ppm, base_reduction_ppm, mva_ppm, cst, csosn, cst_ibs_cbs, valid_from::text AS valid_from,
  valid_to::text AS valid_to, pg_catalog.to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded_at,
  pg_catalog.to_char(superseded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS superseded_at, source_status, source_act, source_url,
  source_article, source_published_on::text AS source_published_on, source_captured_on::text AS source_captured_on, source_document_sha256,
  validated_by, scenarios, notes`;
