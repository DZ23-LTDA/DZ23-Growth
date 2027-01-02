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
 * - PEND-257: a escolha, por estado, sobre a CBS e o IBS na base do ICMS (`chooseIcmsBase`). O plano está em `icms-base-choice.ts`; aqui ele
 *   é gravado inteiro numa transação, com uma trilha por versão (`fiscal_rule.version.create`).
 *
 * Sem relógio próprio: o instante vem do banco (gatilho) ou do relógio injetado (memória).
 */

import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { businessToday } from '../../../../shared/src/business-date.js';
import { ICMS_BASE_EXCEPTION_LABELS, icmsBaseExceptionRisk } from '../../../../shared/src/icms-base-choice.js';
import { AccessDeniedError } from '../../access-control/require-access.js';
import { DEFAULT_BUSINESS_TIME_ZONE, readCompanyTimeZone } from '../../companies/business-time-zone.js';
import { ACCOUNTANT_CONFIRMED_TAG, icmsBaseActOf, icmsBaseAnswerOf, icmsBaseExceptionOf, isIcmsBaseChoice, planIcmsBaseChoice } from './icms-base-choice.js';
import { CATALOG_COLUMNS, COMPANY_COLUMNS, recordCompanyTaxRuleVersion, ruleFromRow } from './tax-rule.repository.js';
import { instantKey, normalizeRuleContent } from './tax-rule.model.js';
import { assertIcmsBaseChoice, assertTaxNotEnded } from './tax-rule.resolver.js';
import { ICMS_BASE_DECISION_CRITERION, STATE_GUIDANCE_TAG, TaxRuleError } from './tax-rule.types.js';

import type { SQL } from 'drizzle-orm';
import type { IcmsBaseAct, IcmsBaseAnswer, IcmsBaseExceptionKind } from '../../../../shared/src/icms-base-choice.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { IcmsBaseChoiceInput } from './icms-base-choice.js';
import type { TaxRuleContent } from './tax-rule.model.js';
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
  /** Versão seguinte de `rule`, ou regra nova (`null`). */
  recordVersion(tx: Tx, scope: CompanyTaxRulesScope, rule: TaxRule | null, content: unknown, actorId: string): Promise<TaxRule>;
  /** Atos publicados pelos estados sobre a base do ICMS (versões correntes do catálogo). */
  listIcmsBaseActs(tx: Tx): Promise<IcmsBaseAct[]>;
  /** Duas escolhas da mesma empresa ao mesmo tempo entram em fila até o fim da transação. */
  lockIcmsBase(tx: Tx, scope: CompanyTaxRulesScope): Promise<void>;
  /** O dia de agora no fuso da empresa. */
  today(tx: Tx, scope: CompanyTaxRulesScope): Promise<string>;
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

export interface IcmsBaseChoiceView extends CompanyTaxRuleView {
  answer: IcmsBaseAnswer;
  /** A empresa disse que já confirmou a escolha com o contador. */
  accountantConfirmed: boolean;
  /** Exceção à orientação do estado: o motivo e quem confirmou. `null` = escolha onde o estado não respondeu. */
  exception: { kind: IcmsBaseExceptionKind; confirmedBy: string } | null;
}

export interface CompanyTaxRulesList {
  companyRules: CompanyTaxRuleView[];
  pendingSource: CompanyTaxRuleView[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function explanationOf(rule: TaxRule): string {
  const exception = icmsBaseExceptionOf(rule);
  if (exception) {
    return `Exceção da empresa à orientação do estado: a CBS e o IBS ${icmsBaseAnswerOf(rule) === 'dentro' ? 'entram' : 'não entram'} na base do ICMS em ${rule.match.ufOrigin}. `
      + `${ICMS_BASE_EXCEPTION_LABELS[exception.kind]}, confirmada por ${exception.confirmedBy}. Motivo: ${rule.notes ?? ''} Registrada por ${rule.source.validatedBy ?? ''}. ${icmsBaseExceptionRisk(rule.match.ufOrigin ?? '')}`;
  }
  if (isIcmsBaseChoice(rule) && rule.source.validatedBy) {
    return `A CBS e o IBS ${icmsBaseAnswerOf(rule) === 'dentro' ? 'entram' : 'não entram'} na base do ICMS em ${rule.match.ufOrigin}. Motivo: ${rule.notes ?? ''} `
      + `Escolha registrada por ${rule.source.validatedBy}. ${rule.scenarios.includes(ACCOUNTANT_CONFIRMED_TAG) ? 'Confirmada com o contador.' : 'Ainda não confirmada com o contador.'}`;
  }
  switch (rule.source.status) {
    case 'pendente_fonte':
      return 'Aguardando ato oficial: sem fonte publicada, o cálculo recusa (TAX_RULE_PENDING_OFFICIAL_SOURCE) e a nota não sai com este imposto. '
        + (rule.notes ? `${rule.notes} ` : '') + 'Nada a fazer até o ato ser publicado e carregado no DZ23.';
    case 'oficial':
      return `${rule.scenarios.includes(STATE_GUIDANCE_TAG) ? '' : 'Regra oficial: '}${rule.source.act}${rule.source.article ? `, ${rule.source.article}` : ''}.`;
    case 'configurada_empresa':
      return rule.source.validatedBy
        ? `Configuração da empresa validada pelo contador (${rule.source.validatedBy}).`
        : 'Configuração da empresa ainda não validada pelo contador: a prévia da nota mostra o aviso até ele validar.';
  }
}

function viewOf(rule: TaxRule, origin: CompanyTaxRuleView['origin']): CompanyTaxRuleView {
  return { ...rule, origin, explanation: explanationOf(rule), awaitingValidation: rule.source.status === 'configurada_empresa' && rule.source.validatedBy === null };
}

const choiceViewOf = (rule: TaxRule): IcmsBaseChoiceView => ({ ...viewOf(rule, 'empresa'), answer: icmsBaseAnswerOf(rule), accountantConfirmed: rule.scenarios.includes(ACCOUNTANT_CONFIRMED_TAG),
  exception: icmsBaseExceptionOf(rule) });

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
      if (icmsBaseExceptionOf(current)) throw new TaxRuleError('TAX_RULE_INVALID', 'A exceção já diz quem confirmou e quem registrou. Para mudar, registre outra em CBS e IBS na base do ICMS.');
      const saved = await this.backend.recordVersion(tx, ctx.scope, current, contentOf(current, ctx.actorId), ctx.actorId);
      await ctx.audit({
        action: 'fiscal_rule.version.validate', resource: 'fiscal_company_tax_rules', recordId: saved.id,
        summary: `Regra da empresa (${saved.taxKind}) validada pelo contador (versão ${saved.version}).`,
        before: { version: current.version, validatedBy: current.source.validatedBy }, after: { version: saved.version, validatedBy: saved.source.validatedBy },
      }, tx);
      return { rule: viewOf(saved, 'empresa'), replayed: false };
    });
  }

  /** PEND-257: o dia da empresa, os atos dos estados e as escolhas correntes. */
  async icmsBase(scope: CompanyTaxRulesScope): Promise<{ today: string; acts: IcmsBaseAct[]; choices: IcmsBaseChoiceView[] }> {
    return this.backend.transaction(scope, async (tx) => ({
      today: await this.backend.today(tx, scope),
      acts: await this.backend.listIcmsBaseActs(tx),
      choices: await this.icmsBaseChoices(tx, scope),
    }));
  }

  /**
   * PEND-257: grava a escolha do estado de `validFrom` em diante. Pedido igual ao que já está gravado não cria versão. A exceção à orientação do
   * estado só é criada, trocada ou desfeita por quem `mayMakeException` (dono da empresa ou contador).
   */
  async chooseIcmsBase(ctx: { scope: CompanyTaxRulesScope; actorId: string; mayMakeException?: boolean; audit: CompanyTaxRuleAudit }, input: IcmsBaseChoiceInput):
    Promise<{ choices: IcmsBaseChoiceView[]; replayed: boolean }> {
    return this.backend.transaction(ctx.scope, async (tx) => {
      await this.backend.lockIcmsBase(tx, ctx.scope);
      const steps = planIcmsBaseChoice(await this.backend.listCompanyRules(tx, ctx.scope), await this.backend.listIcmsBaseActs(tx), input,
        { companyId: ctx.scope.companyId, actorId: ctx.actorId, today: await this.backend.today(tx, ctx.scope) });
      const described = (rule: TaxRule) => ({ version: rule.version, uf: input.uf, answer: icmsBaseAnswerOf(rule), validFrom: rule.validFrom, validTo: rule.validTo, reason: rule.notes,
        ...(icmsBaseExceptionOf(rule) ? { exception: icmsBaseExceptionOf(rule) } : {}) });
      const touches = (rule: TaxRuleContent | null) => rule !== null && icmsBaseExceptionOf(rule) !== null;
      if (!ctx.mayMakeException && steps.some(({ rule, content }) => touches(rule) || touches(content))) {
        throw new AccessDeniedError('ACCESS_ACTION_DENIED', 'Só o dono da empresa ou o contador registra, troca ou encerra uma exceção à orientação do estado. Nada foi gravado.');
      }
      for (const { rule, content } of steps) {
        const saved = await this.backend.recordVersion(tx, ctx.scope, rule, content, ctx.actorId);
        await ctx.audit({
          action: 'fiscal_rule.version.create', resource: 'fiscal_company_tax_rules', recordId: saved.id,
          summary: rule && touches(rule) && !input.exception ? `Exceção à orientação do estado de ${input.uf} encerrada (versão ${saved.version}).`
            : `${input.exception ? 'Exceção à orientação do estado: ' : ''}CBS e IBS ${icmsBaseAnswerOf(saved)} da base do ICMS em ${input.uf} (versão ${saved.version}).`,
          ...(rule ? { before: described(rule) } : {}), after: { ...described(saved), ...(saved.notes === input.reason.trim() ? {} : { changeReason: input.reason.trim() }) },
        }, tx);
      }
      return { choices: (await this.icmsBaseChoices(tx, ctx.scope)).filter((choice) => choice.match.ufOrigin === input.uf), replayed: steps.length === 0 };
    });
  }

  private async icmsBaseChoices(tx: Tx, scope: CompanyTaxRulesScope): Promise<IcmsBaseChoiceView[]> {
    const rules = (await this.backend.listCompanyRules(tx, scope)).filter(isIcmsBaseChoice);
    const order = (rule: TaxRule) => `${rule.match.ufOrigin} ${rule.validFrom}`;
    return rules.sort((a, b) => (order(a) < order(b) ? -1 : 1)).map(choiceViewOf);
  }
}

/* ------------------------------------------------------------------------------------------------
 * Postgres (dz23_app no escopo da empresa; o catálogo é lido pelo app, escrito só pelo migrador)
 * ---------------------------------------------------------------------------------------------- */

type Executor = { execute(query: SQL): Promise<{ rows: unknown[] }> };

export function postgresCompanyTaxRulesBackend(database: Pick<DatabaseService, 'withTenantScope'>, clock: TaxClock): CompanyTaxRulesBackend<DatabaseTransaction> {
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
    recordVersion: (tx, scope, rule, content, actorId) =>
      recordCompanyTaxRuleVersion(tx, scope, { ruleId: rule?.id ?? randomUUID(), expectedVersion: rule?.version ?? null, content }, actorId),
    async listIcmsBaseActs(tx) {
      const result = await run(tx, sql`SELECT ${CATALOG_COLUMNS} FROM public.fiscal_tax_rules AS r
        WHERE r.superseded_at IS NULL AND r.source_status = 'oficial' AND r.tax_kind = 'icms' AND r.scope_kind = 'uf'
          AND r.match ->> 'operationId' = ${ICMS_BASE_DECISION_CRITERION} ORDER BY r.scope_uf, r.valid_from`);
      return (result.rows as RuleRow[]).map(ruleFromRow).map(icmsBaseActOf).filter((act) => act !== null);
    },
    async lockIcmsBase(tx, scope) {
      await run(tx, sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`fiscal-icms-base:${scope.tenantId}:${scope.companyId}`}, 0))`);
    },
    today: async (tx, scope) => businessToday(clock.now(), await readCompanyTimeZone(tx as unknown as Executor, scope)),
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
      const current = rule && rows.find((item) => same(item.owner, scope) && item.rule.id === rule.id && item.rule.supersededAt === null);
      if (rule && (!current || current.rule.version !== rule.version)) throw new TaxRuleError('TAX_RULE_VERSION_CONFLICT');
      const catalog = rows.filter((item) => item.owner === null && item.rule.supersededAt === null).map((item) => item.rule);
      assertTaxNotEnded(content as TaxRule, catalog);
      assertIcmsBaseChoice(content as TaxRule, catalog);
      const at = instantKey(clock.now());
      if (current) current.rule = { ...current.rule, supersededAt: at };
      const next: TaxRule = { ...(rule ? content as Omit<TaxRule, 'id' | 'version' | 'recordedAt' | 'supersededAt'> : normalizeRuleContent(content, { catalog: false })),
        id: rule?.id ?? randomUUID(), version: (rule?.version ?? 0) + 1, recordedAt: at, supersededAt: null };
      rows.push({ owner: { ...scope }, rule: next });
      return copy(next);
    },
    async listIcmsBaseActs() {
      return rows.filter((row) => row.owner === null && row.rule.supersededAt === null).map((row) => icmsBaseActOf(row.rule)).filter((act) => act !== null);
    },
    lockIcmsBase: async () => undefined,
    today: async () => businessToday(clock.now(), DEFAULT_BUSINESS_TIME_ZONE),
  };
}
