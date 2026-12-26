/**
 * F4-C1 + I5 (lacuna de servidor da tela de Configurações fiscais): leitura das regras tributárias da empresa com a fonte e
 * quem validou, a lista das regras `pendente_fonte` (o cálculo recusa enquanto não houver ato oficial) e a validação de uma
 * regra configurada pela empresa pelo contador.
 *
 * - Leitura: só as versões CORRENTES (`superseded_at` nulo). Regras da empresa (`fiscal_company_tax_rules`, RLS) + regras do
 *   catálogo nacional/UF/município (`fiscal_tax_rules`) com `pendente_fonte`, cada uma com a explicação em pt-BR.
 * - Validar: grava VERSÃO NOVA com o mesmo conteúdo e `validatedBy` = quem validou (correção nunca edita a linha; C1). Só
 *   regra `configurada_empresa` (oficial já tem ato; `pendente_fonte` não vira válida sem ato). Versão esperada diferente →
 *   409 TAX_RULE_VERSION_CONFLICT. Trilha `fiscal_rule.version.validate` na mesma transação.
 *
 * Sem relógio próprio: o instante vem do banco (gatilho) ou do relógio injetado (memória).
 */

import { sql } from 'drizzle-orm';

import { CATALOG_COLUMNS, COMPANY_COLUMNS, recordCompanyTaxRuleVersion, ruleFromRow } from './tax-rule.repository.js';
import { instantKey } from './tax-rule.model.js';
import { assertIcmsBaseChoice, assertTaxNotEnded } from './tax-rule.resolver.js';
import { TaxRuleError } from './tax-rule.types.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { RuleRow } from './tax-rule.repository.js';
import type { TaxClock, TaxRule } from './tax-rule.types.js';

export type CompanyTaxRulesScope = { tenantId: string; companyId: string };

export interface CompanyTaxRulesBackend<Tx = unknown> {
  transaction<T>(scope: CompanyTaxRulesScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Versões correntes das regras da empresa. */
  listCompanyRules(tx: Tx, scope: CompanyTaxRulesScope): Promise<TaxRule[]>;
  /** Versões correntes do catálogo (sem inquilino) com `pendente_fonte`. */
  listPendingCatalogRules(tx: Tx): Promise<TaxRule[]>;
  /** A versão corrente de uma regra da empresa (travada até o fim da transação). */
  findCurrentCompanyRule(tx: Tx, scope: CompanyTaxRulesScope, ruleId: string): Promise<TaxRule | null>;
  recordVersion(tx: Tx, scope: CompanyTaxRulesScope, rule: TaxRule, content: unknown, actorId: string): Promise<TaxRule>;
}

export type CompanyTaxRuleAudit = (event: {
  action: string; resource: 'fiscal_company_tax_rules'; recordId: string; summary: string; before?: Record<string, unknown>; after?: Record<string, unknown>;
}, tx: unknown) => Promise<void>;

export interface CompanyTaxRuleView extends TaxRule {
  /** Origem da regra: `empresa` (configuração da empresa) ou `catalogo` (nacional, UF, município). */
  origin: 'empresa' | 'catalogo';
  /** O que a tela mostra sobre a fonte e a validação (pt-BR, com a próxima ação). */
  explanation: string;
  /** Regra da empresa configurada e ainda não validada pelo contador. */
  awaitingValidation: boolean;
}

export interface CompanyTaxRulesList {
  companyRules: CompanyTaxRuleView[];
  pendingSource: CompanyTaxRuleView[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function explanationOf(rule: TaxRule): string {
  switch (rule.source.status) {
    case 'pendente_fonte':
      return 'Aguardando ato oficial: sem fonte publicada, o cálculo recusa (TAX_RULE_PENDING_OFFICIAL_SOURCE) e a nota não sai com este imposto. '
        + (rule.notes ? `${rule.notes} ` : '') + 'Nada a fazer até o ato ser publicado e carregado no DZ23.';
    case 'oficial':
      return `Regra oficial: ${rule.source.act}${rule.source.article ? `, ${rule.source.article}` : ''}.`;
    case 'configurada_empresa':
      return rule.source.validatedBy
        ? `Configuração da empresa validada pelo contador (${rule.source.validatedBy}).`
        : 'Configuração da empresa ainda não validada pelo contador: a prévia da nota mostra o aviso até ele validar.';
  }
}

function viewOf(rule: TaxRule, origin: CompanyTaxRuleView['origin']): CompanyTaxRuleView {
  return { ...rule, origin, explanation: explanationOf(rule), awaitingValidation: rule.source.status === 'configurada_empresa' && rule.source.validatedBy === null };
}

/** Conteúdo da versão nova (o mesmo da corrente, com quem validou). */
function contentOf(rule: TaxRule, validatedBy: string): Record<string, unknown> {
  const { id: _id, version: _version, recordedAt: _recorded, supersededAt: _superseded, ...content } = rule;
  return { ...content, source: { ...rule.source, validatedBy } };
}

export class CompanyTaxRulesService<Tx = unknown> {
  constructor(private readonly backend: CompanyTaxRulesBackend<Tx>) {}

  async list(scope: CompanyTaxRulesScope): Promise<CompanyTaxRulesList> {
    return this.backend.transaction(scope, async (tx) => {
      const company = (await this.backend.listCompanyRules(tx, scope)).map((rule) => viewOf(rule, 'empresa'));
      const catalog = (await this.backend.listPendingCatalogRules(tx)).map((rule) => viewOf(rule, 'catalogo'));
      return {
        companyRules: company,
        pendingSource: [...catalog, ...company.filter((rule) => rule.source.status === 'pendente_fonte')],
      };
    });
  }

  async validate(ctx: { scope: CompanyTaxRulesScope; actorId: string; audit: CompanyTaxRuleAudit }, ruleId: string, input: { expectedVersion: number }):
    Promise<{ rule: CompanyTaxRuleView; replayed: boolean }> {
    if (!UUID.test(ruleId)) throw new TaxRuleError('TAX_RULE_INVALID', 'Id da regra inválido.');
    return this.backend.transaction(ctx.scope, async (tx) => {
      const current = await this.backend.findCurrentCompanyRule(tx, ctx.scope, ruleId.toLowerCase());
      if (!current) throw new TaxRuleError('TAX_RULE_INVALID', 'Regra da empresa não encontrada. Atualize a lista.');
      // Repetir a validação já gravada (mesma pessoa, versão seguinte) devolve a mesma versão.
      if (current.version === input.expectedVersion + 1 && current.source.validatedBy === ctx.actorId) return { rule: viewOf(current, 'empresa'), replayed: true };
      if (current.version !== input.expectedVersion) throw new TaxRuleError('TAX_RULE_VERSION_CONFLICT');
      if (current.source.status !== 'configurada_empresa') {
        throw new TaxRuleError('TAX_RULE_INVALID', current.source.status === 'pendente_fonte'
          ? 'Regra sem ato oficial não é validada: ela continua pendente até a fonte ser publicada.'
          : 'Regra oficial já tem o ato como fonte; não precisa de validação.');
      }
      const saved = await this.backend.recordVersion(tx, ctx.scope, current, contentOf(current, ctx.actorId), ctx.actorId);
      await ctx.audit({
        action: 'fiscal_rule.version.validate', resource: 'fiscal_company_tax_rules', recordId: saved.id,
        summary: `Regra da empresa (${saved.taxKind}) validada pelo contador (versão ${saved.version}).`,
        before: { version: current.version, validatedBy: current.source.validatedBy }, after: { version: saved.version, validatedBy: saved.source.validatedBy },
      }, tx);
      return { rule: viewOf(saved, 'empresa'), replayed: false };
    });
  }
}

/* ------------------------------------------------------------------------------------------------
 * Postgres (dz23_app no escopo da empresa; o catálogo é lido pelo app, escrito só pelo migrador)
 * ---------------------------------------------------------------------------------------------- */

type Executor = { execute(query: SQL): Promise<{ rows: unknown[] }> };

export function postgresCompanyTaxRulesBackend(database: Pick<DatabaseService, 'withTenantScope'>): CompanyTaxRulesBackend<DatabaseTransaction> {
  const run = (tx: DatabaseTransaction, query: SQL) => (tx as unknown as Executor).execute(query);
  return {
    transaction: (scope, work) => database.withTenantScope(scope, work),
    async listCompanyRules(tx, scope) {
      const result = await run(tx, sql`SELECT ${COMPANY_COLUMNS} FROM public.fiscal_company_tax_rules AS c
        WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.superseded_at IS NULL
        ORDER BY c.tax_kind, c.valid_from, c.rule_id`);
      return (result.rows as RuleRow[]).map(ruleFromRow);
    },
    async listPendingCatalogRules(tx) {
      const result = await run(tx, sql`SELECT ${CATALOG_COLUMNS} FROM public.fiscal_tax_rules AS r
        WHERE r.superseded_at IS NULL AND r.source_status = 'pendente_fonte' ORDER BY r.tax_kind, r.valid_from, r.rule_id`);
      return (result.rows as RuleRow[]).map(ruleFromRow);
    },
    async findCurrentCompanyRule(tx, scope, ruleId) {
      const result = await run(tx, sql`SELECT ${COMPANY_COLUMNS} FROM public.fiscal_company_tax_rules AS c
        WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.rule_id = ${ruleId}::uuid AND c.superseded_at IS NULL
        FOR UPDATE`);
      const row = result.rows[0] as RuleRow | undefined;
      return row ? ruleFromRow(row) : null;
    },
    recordVersion: (tx, scope, rule, content, actorId) => recordCompanyTaxRuleVersion(tx, scope, { ruleId: rule.id, expectedVersion: rule.version, content }, actorId),
  };
}

/* ------------------------------------------------------------------------------------------------
 * Memória (app de teste): versões correntes e históricas, com o relógio injetado
 * ---------------------------------------------------------------------------------------------- */

export type InMemoryCompanyTaxRulesBackend = CompanyTaxRulesBackend<unknown> & {
  readonly rows: Array<{ owner: CompanyTaxRulesScope | null; rule: TaxRule }>;
};

export function inMemoryCompanyTaxRulesBackend(clock: TaxClock): InMemoryCompanyTaxRulesBackend {
  const rows: Array<{ owner: CompanyTaxRulesScope | null; rule: TaxRule }> = [];
  const same = (owner: CompanyTaxRulesScope | null, scope: CompanyTaxRulesScope) => owner !== null && owner.tenantId === scope.tenantId && owner.companyId === scope.companyId;
  const copy = <T>(value: T): T => structuredClone(value);
  return {
    rows,
    transaction: async (_scope, work) => work(undefined),
    async listCompanyRules(_tx, scope) {
      return rows.filter((row) => same(row.owner, scope) && row.rule.supersededAt === null).map((row) => copy(row.rule));
    },
    async listPendingCatalogRules() {
      return rows.filter((row) => row.owner === null && row.rule.supersededAt === null && row.rule.source.status === 'pendente_fonte').map((row) => copy(row.rule));
    },
    async findCurrentCompanyRule(_tx, scope, ruleId) {
      const row = rows.find((item) => same(item.owner, scope) && item.rule.id === ruleId && item.rule.supersededAt === null);
      return row ? copy(row.rule) : null;
    },
    async recordVersion(_tx, scope, rule, content, _actorId) {
      const current = rows.find((item) => same(item.owner, scope) && item.rule.id === rule.id && item.rule.supersededAt === null);
      if (!current || current.rule.version !== rule.version) throw new TaxRuleError('TAX_RULE_VERSION_CONFLICT');
      const catalog = rows.filter((item) => item.owner === null && item.rule.supersededAt === null).map((item) => item.rule);
      assertTaxNotEnded(content as TaxRule, catalog);
      assertIcmsBaseChoice(content as TaxRule, catalog);
      const at = instantKey(clock.now());
      current.rule = { ...current.rule, supersededAt: at };
      const next: TaxRule = { ...(content as Omit<TaxRule, 'id' | 'version' | 'recordedAt' | 'supersededAt'>), id: rule.id, version: rule.version + 1, recordedAt: at, supersededAt: null };
      rows.push({ owner: { ...scope }, rule: next });
      return copy(next);
    },
  };
}
