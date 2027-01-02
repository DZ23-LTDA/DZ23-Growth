/**
 * F4-C2 (migração 20261210000500_f4_perfil_fiscal.sql): leitura e gravação do perfil fiscal e das regras por operação.
 *
 * - `public.fiscal_profile_versions` e `public.fiscal_operation_rules`: RLS por empresa; o app só insere e fecha a
 *   versão corrente (`superseded_at`/`superseded_by`); o gatilho grava os instantes (`recorded_at`, `superseded_at`) com
 *   o instante da transação, então fechar e inserir na MESMA transação dá intervalos de conhecimento `[T1, T)` e `[T, ∞)`
 *   sem sobreposição (a exclusão do banco não estoura). Ordem fixa: fecha, depois insere.
 * - A rota e a auditoria `fiscal_rule.*` na mesma transação são de quem chama (serviço).
 *
 * Este arquivo não lê relógio: o instante vem do banco (gatilho) e a consulta recebe `knownAt`.
 */
import { sql } from 'drizzle-orm';

import { FiscalProfileError } from './fiscal-profile.types.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type {
  FiscalProfileContent,
  FiscalProfileScope,
  FiscalProfileVersion,
  OperationRule,
  OperationRuleContent,
  OperationRuleTaxes,
} from './fiscal-profile.types.js';

/* ------------------------------------------------------------------------------------------------
 * Linhas e porta
 * ---------------------------------------------------------------------------------------------- */

export type ProfileRow = FiscalProfileVersion & { requestKey: string | null; requestSha256: string | null };
export type NewProfileRow = FiscalProfileContent & {
  establishmentId: string; validFrom: string; validTo: string | null; reason: string; requestKey: string | null; requestSha256: string | null;
};
export type OperationRuleRow = OperationRule & { requestKey: string | null; requestSha256: string | null };
export type NewOperationRuleRow = OperationRuleContent & {
  ruleId: string; version: number; defaultKey: string | null; requestKey: string | null; requestSha256: string | null;
};

export interface FiscalProfileRepository<Tx = unknown> {
  /** O estabelecimento é desta empresa? `lock` trava a linha (serializa duas mudanças do mesmo perfil). */
  establishmentExists(tx: Tx, scope: FiscalProfileScope, establishmentId: string, lock: boolean): Promise<boolean>;
  /** Versões do estabelecimento conhecidas em `knownAt` (`null` = as correntes), por `validFrom`. */
  profileRows(tx: Tx, scope: FiscalProfileScope, establishmentId: string, knownAt: string | null): Promise<ProfileRow[]>;
  /** Igual a `profileRows`, para vários estabelecimentos numa leitura só. */
  profileRowsOf(tx: Tx, scope: FiscalProfileScope, establishmentIds: readonly string[], knownAt: string | null): Promise<ProfileRow[]>;
  /** Todas as versões (história), por `recordedAt` e `validFrom`. */
  profileHistory(tx: Tx, scope: FiscalProfileScope, establishmentId: string): Promise<ProfileRow[]>;
  profileByRequestKey(tx: Tx, scope: FiscalProfileScope, requestKey: string): Promise<ProfileRow | null>;
  supersedeProfiles(tx: Tx, scope: FiscalProfileScope, ids: readonly string[], actorId: string): Promise<void>;
  insertProfile(tx: Tx, scope: FiscalProfileScope, row: NewProfileRow, actorId: string): Promise<ProfileRow>;

  /** Versões das regras conhecidas em `knownAt` (`null` = as correntes). */
  operationRules(tx: Tx, scope: FiscalProfileScope, knownAt: string | null): Promise<OperationRuleRow[]>;
  operationRuleVersions(tx: Tx, scope: FiscalProfileScope, ruleId: string): Promise<OperationRuleRow[]>;
  /** Versão corrente da regra, travada (`FOR UPDATE`). */
  lockCurrentOperationRule(tx: Tx, scope: FiscalProfileScope, ruleId: string): Promise<OperationRuleRow | null>;
  /** Alguma versão da regra existe (corrente ou não)? */
  operationRuleExists(tx: Tx, scope: FiscalProfileScope, ruleId: string): Promise<boolean>;
  operationRuleByRequestKey(tx: Tx, scope: FiscalProfileScope, requestKey: string): Promise<OperationRuleRow | null>;
  supersedeOperationRule(tx: Tx, scope: FiscalProfileScope, ruleId: string, version: number, actorId: string): Promise<void>;
  insertOperationRule(tx: Tx, scope: FiscalProfileScope, row: NewOperationRuleRow, actorId: string): Promise<OperationRuleRow>;
  /** A-07: trava da empresa para instalar as regras padrão (até o fim da transação): duas instalações ao mesmo tempo esperam a vez. */
  lockOperationRuleDefaults(tx: Tx, scope: FiscalProfileScope): Promise<void>;
}

export interface FiscalProfileBackend<Tx = unknown> {
  readonly repository: FiscalProfileRepository<Tx>;
  transaction<T>(scope: FiscalProfileScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Transação de banco para a trilha gravar junto; `undefined` em memória. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type Executor = { execute(query: SQL): Promise<{ rows: unknown[] }> };
const exec = (tx: DatabaseTransaction) => tx as unknown as Executor;

/** Instante com microssegundo, em UTC (`AAAA-MM-DDTHH:MM:SS.ffffffZ`). */
const instantText = (column: string) => `pg_catalog.to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const PROFILE_COLUMNS = sql.raw(`p.id::text AS id, p.establishment_id::text AS establishment_id, p.regime, p.crt, p.pis_cofins_regime, p.ibs_cbs_regime,
  p.iss_retention_default, p.nfce_csc_configured, p.fiscal_provider_override, p.fiscal_provider_models, p.emission_environment, p.valid_from::text AS valid_from,
  p.valid_to::text AS valid_to, ${instantText('p.recorded_at')} AS recorded_at, ${instantText('p.superseded_at')} AS superseded_at,
  p.created_by, p.reason, p.request_key::text AS request_key, p.request_sha256`);

const RULE_COLUMNS = sql.raw(`r.rule_id::text AS rule_id, r.version, r.default_key, r.name, r.document_type, r.purpose, r.cfop_internal,
  r.cfop_interstate, r.cfop_export, r.taxes, r.valid_from::text AS valid_from, r.valid_to::text AS valid_to, r.validated_by,
  ${instantText('r.recorded_at')} AS recorded_at, ${instantText('r.superseded_at')} AS superseded_at, r.created_by,
  r.request_key::text AS request_key, r.request_sha256`);

type ProfileDbRow = {
  id: string; establishment_id: string; regime: ProfileRow['regime']; crt: ProfileRow['crt']; pis_cofins_regime: ProfileRow['pisCofinsRegime'];
  ibs_cbs_regime: ProfileRow['ibsCbsRegime']; iss_retention_default: boolean; nfce_csc_configured: boolean;
  fiscal_provider_override: ProfileRow['fiscalProviderOverride']; fiscal_provider_models: ProfileRow['fiscalProviderModels']; emission_environment: ProfileRow['emissionEnvironment']; valid_from: string;
  valid_to: string | null; recorded_at: string; superseded_at: string | null; created_by: string; reason: string; request_key: string | null;
  request_sha256: string | null;
};

type RuleDbRow = {
  rule_id: string; version: number | string; default_key: string | null; name: string; document_type: OperationRule['documentType'];
  purpose: OperationRule['purpose']; cfop_internal: string | null; cfop_interstate: string | null; cfop_export: string | null;
  taxes: OperationRuleTaxes; valid_from: string; valid_to: string | null; validated_by: string | null; recorded_at: string;
  superseded_at: string | null; created_by: string; request_key: string | null; request_sha256: string | null;
};

function profileFromDb(row: ProfileDbRow): ProfileRow {
  return {
    id: row.id, establishmentId: row.establishment_id, regime: row.regime, crt: row.crt, pisCofinsRegime: row.pis_cofins_regime,
    ibsCbsRegime: row.ibs_cbs_regime, issRetentionDefault: row.iss_retention_default, nfceCscConfigured: row.nfce_csc_configured,
    fiscalProviderOverride: row.fiscal_provider_override, fiscalProviderModels: row.fiscal_provider_models ?? null, emissionEnvironment: row.emission_environment, validFrom: row.valid_from,
    validTo: row.valid_to, recordedAt: row.recorded_at, supersededAt: row.superseded_at, changedBy: row.created_by, reason: row.reason,
    requestKey: row.request_key, requestSha256: row.request_sha256,
  };
}

function ruleFromDb(row: RuleDbRow): OperationRuleRow {
  const taxes = row.taxes;
  return {
    id: row.rule_id, version: Number(row.version), defaultKey: row.default_key, name: row.name, documentType: row.document_type,
    purpose: row.purpose, cfopInternal: row.cfop_internal, cfopInterstate: row.cfop_interstate, cfopExport: row.cfop_export,
    icms: { ...taxes.icms }, ipi: { ...taxes.ipi }, pisCofins: { ...taxes.pisCofins }, iss: { ...taxes.iss }, ibsCbs: { ...taxes.ibsCbs },
    validFrom: row.valid_from, validTo: row.valid_to, validatedBy: row.validated_by, recordedAt: row.recorded_at, supersededAt: row.superseded_at,
    changedBy: row.created_by, requestKey: row.request_key, requestSha256: row.request_sha256,
  };
}

/** F4-FOCUS-PONTE: lista de modelos da reserva como `text[]` do Postgres (`NULL` = todos). */
const modelsArray = (models: readonly string[] | null): SQL => (models === null ? sql`NULL::text[]` : sql`ARRAY[${sql.join(models.map((model) => sql`${model}`), sql`, `)}]::text[]`);

const knownFilter = (alias: 'p' | 'r', knownAt: string | null) => (knownAt === null
  ? sql.raw(`${alias}.superseded_at IS NULL`)
  : sql`${sql.raw(alias)}.recorded_at <= ${knownAt}::timestamptz AND (${sql.raw(alias)}.superseded_at IS NULL OR ${knownAt}::timestamptz < ${sql.raw(alias)}.superseded_at)`);

export class PostgresFiscalProfileRepository implements FiscalProfileRepository<DatabaseTransaction> {
  async establishmentExists(tx: DatabaseTransaction, scope: FiscalProfileScope, establishmentId: string, lock: boolean): Promise<boolean> {
    const result = await exec(tx).execute(sql`
      SELECT 1 FROM public.company_establishments
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${establishmentId}::uuid
       ${lock ? sql.raw('FOR UPDATE') : sql.raw('')}`);
    return result.rows.length > 0;
  }

  async profileRows(tx: DatabaseTransaction, scope: FiscalProfileScope, establishmentId: string, knownAt: string | null): Promise<ProfileRow[]> {
    return this.profileRowsOf(tx, scope, [establishmentId], knownAt);
  }

  async profileRowsOf(tx: DatabaseTransaction, scope: FiscalProfileScope, establishmentIds: readonly string[], knownAt: string | null): Promise<ProfileRow[]> {
    if (establishmentIds.length === 0) return [];
    const result = await exec(tx).execute(sql`
      SELECT ${PROFILE_COLUMNS} FROM public.fiscal_profile_versions AS p
       WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId}
         AND p.establishment_id IN (${sql.join(establishmentIds.map((id) => sql`${id}::uuid`), sql`, `)})
         AND ${knownFilter('p', knownAt)}
       ORDER BY p.valid_from`);
    return (result.rows as ProfileDbRow[]).map(profileFromDb);
  }

  async profileHistory(tx: DatabaseTransaction, scope: FiscalProfileScope, establishmentId: string): Promise<ProfileRow[]> {
    const result = await exec(tx).execute(sql`
      SELECT ${PROFILE_COLUMNS} FROM public.fiscal_profile_versions AS p
       WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.establishment_id = ${establishmentId}::uuid
       ORDER BY p.recorded_at, p.valid_from`);
    return (result.rows as ProfileDbRow[]).map(profileFromDb);
  }

  async profileByRequestKey(tx: DatabaseTransaction, scope: FiscalProfileScope, requestKey: string): Promise<ProfileRow | null> {
    const result = await exec(tx).execute(sql`
      SELECT ${PROFILE_COLUMNS} FROM public.fiscal_profile_versions AS p
       WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.request_key = ${requestKey}::uuid`);
    const row = result.rows[0] as ProfileDbRow | undefined;
    return row ? profileFromDb(row) : null;
  }

  async supersedeProfiles(tx: DatabaseTransaction, scope: FiscalProfileScope, ids: readonly string[], actorId: string): Promise<void> {
    if (ids.length === 0) return;
    // O valor é só o pedido de fechar: o gatilho grava o instante da transação (o mesmo do recorded_at das novas).
    const result = await exec(tx).execute(sql`
      UPDATE public.fiscal_profile_versions SET superseded_at = recorded_at, superseded_by = ${actorId}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND superseded_at IS NULL
         AND id IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})
      RETURNING id`);
    if (result.rows.length !== ids.length) throw new FiscalProfileError('FISCAL_PREVIEW_STALE');
  }

  async insertProfile(tx: DatabaseTransaction, scope: FiscalProfileScope, row: NewProfileRow, actorId: string): Promise<ProfileRow> {
    const result = await exec(tx).execute(sql`
      INSERT INTO public.fiscal_profile_versions AS p (tenant_id, company_id, establishment_id, regime, crt, pis_cofins_regime, ibs_cbs_regime,
          iss_retention_default, nfce_csc_configured, fiscal_provider_override, fiscal_provider_models, emission_environment, valid_from, valid_to, reason, request_key,
          request_sha256, created_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${row.establishmentId}::uuid, ${row.regime}, ${row.crt}, ${row.pisCofinsRegime}, ${row.ibsCbsRegime},
          ${row.issRetentionDefault}, ${row.nfceCscConfigured}, ${row.fiscalProviderOverride}, ${modelsArray(row.fiscalProviderModels)}, ${row.emissionEnvironment}, ${row.validFrom}::date,
          ${row.validTo}::date, ${row.reason}, ${row.requestKey}::uuid, ${row.requestSha256}, ${actorId})
      RETURNING ${PROFILE_COLUMNS}`);
    return profileFromDb(result.rows[0] as ProfileDbRow);
  }

  async operationRules(tx: DatabaseTransaction, scope: FiscalProfileScope, knownAt: string | null): Promise<OperationRuleRow[]> {
    const result = await exec(tx).execute(sql`
      SELECT ${RULE_COLUMNS} FROM public.fiscal_operation_rules AS r
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND ${knownFilter('r', knownAt)}
       ORDER BY r.name_key, r.valid_from, r.rule_id`);
    return (result.rows as RuleDbRow[]).map(ruleFromDb);
  }

  async operationRuleVersions(tx: DatabaseTransaction, scope: FiscalProfileScope, ruleId: string): Promise<OperationRuleRow[]> {
    const result = await exec(tx).execute(sql`
      SELECT ${RULE_COLUMNS} FROM public.fiscal_operation_rules AS r
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.rule_id = ${ruleId}::uuid
       ORDER BY r.version`);
    return (result.rows as RuleDbRow[]).map(ruleFromDb);
  }

  async lockCurrentOperationRule(tx: DatabaseTransaction, scope: FiscalProfileScope, ruleId: string): Promise<OperationRuleRow | null> {
    const result = await exec(tx).execute(sql`
      SELECT ${RULE_COLUMNS} FROM public.fiscal_operation_rules AS r
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.rule_id = ${ruleId}::uuid AND r.superseded_at IS NULL
       FOR UPDATE`);
    const row = result.rows[0] as RuleDbRow | undefined;
    return row ? ruleFromDb(row) : null;
  }

  async operationRuleExists(tx: DatabaseTransaction, scope: FiscalProfileScope, ruleId: string): Promise<boolean> {
    const result = await exec(tx).execute(sql`
      SELECT 1 FROM public.fiscal_operation_rules
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND rule_id = ${ruleId}::uuid LIMIT 1`);
    return result.rows.length > 0;
  }

  async operationRuleByRequestKey(tx: DatabaseTransaction, scope: FiscalProfileScope, requestKey: string): Promise<OperationRuleRow | null> {
    const result = await exec(tx).execute(sql`
      SELECT ${RULE_COLUMNS} FROM public.fiscal_operation_rules AS r
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.request_key = ${requestKey}::uuid`);
    const row = result.rows[0] as RuleDbRow | undefined;
    return row ? ruleFromDb(row) : null;
  }

  async supersedeOperationRule(tx: DatabaseTransaction, scope: FiscalProfileScope, ruleId: string, version: number, actorId: string): Promise<void> {
    await exec(tx).execute(sql`
      UPDATE public.fiscal_operation_rules SET superseded_at = recorded_at, superseded_by = ${actorId}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND rule_id = ${ruleId}::uuid AND version = ${version}`);
  }

  async insertOperationRule(tx: DatabaseTransaction, scope: FiscalProfileScope, row: NewOperationRuleRow, actorId: string): Promise<OperationRuleRow> {
    const result = await exec(tx).execute(sql`
      INSERT INTO public.fiscal_operation_rules AS r (tenant_id, company_id, rule_id, version, default_key, name, document_type, purpose,
          cfop_internal, cfop_interstate, cfop_export, taxes, valid_from, valid_to, validated_by, request_key, request_sha256, created_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${row.ruleId}::uuid, ${row.version}, ${row.defaultKey}, ${row.name}, ${row.documentType},
          ${row.purpose}, ${row.cfopInternal}, ${row.cfopInterstate}, ${row.cfopExport}, ${JSON.stringify(row.taxes)}::jsonb, ${row.validFrom}::date,
          ${row.validTo}::date, ${row.validatedBy}, ${row.requestKey}::uuid, ${row.requestSha256}, ${actorId})
      RETURNING ${RULE_COLUMNS}`);
    return ruleFromDb(result.rows[0] as RuleDbRow);
  }

  async lockOperationRuleDefaults(tx: DatabaseTransaction, scope: FiscalProfileScope): Promise<void> {
    await exec(tx).execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`dz23:f4:operation-rule-defaults:${scope.tenantId}:${scope.companyId}`}, 0))`);
  }
}

export function postgresFiscalProfileBackend(database: Pick<DatabaseService, 'withTenantScope'>): FiscalProfileBackend<DatabaseTransaction> {
  return {
    repository: new PostgresFiscalProfileRepository(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Recusa do banco → erro do domínio
 * ---------------------------------------------------------------------------------------------- */

type PgErrorLike = { code?: string; constraint?: string; hint?: string; cause?: PgErrorLike };

function pgError(error: unknown): PgErrorLike | null {
  let current = error as PgErrorLike | undefined;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) return current;
    current = current.cause;
  }
  return null;
}

const CONSTRAINT_ERRORS: Readonly<Record<string, FiscalProfileError['code']>> = {
  fiscal_operation_rules_no_name_overlap: 'FISCAL_OPERATION_RULE_NAME_TAKEN',
  fiscal_operation_rules_current_key: 'FISCAL_OPERATION_RULE_VERSION_CONFLICT',
  fiscal_operation_rules_version_key: 'FISCAL_OPERATION_RULE_VERSION_CONFLICT',
  fiscal_operation_rules_request_key: 'FISCAL_OPERATION_RULE_IDEMPOTENCY_CONFLICT',
  fiscal_profile_versions_no_overlap: 'FISCAL_PREVIEW_STALE',
  fiscal_profile_versions_request_key: 'FISCAL_PROFILE_IDEMPOTENCY_CONFLICT',
  fiscal_profile_versions_establishment_fkey: 'FISCAL_PROFILE_ESTABLISHMENT_NOT_FOUND',
};

export function translateFiscalProfileError(error: unknown): unknown {
  if (error instanceof FiscalProfileError) return error;
  const failure = pgError(error);
  if (!failure) return error;
  if (failure.constraint && CONSTRAINT_ERRORS[failure.constraint]) return new FiscalProfileError(CONSTRAINT_ERRORS[failure.constraint]!);
  if (failure.code === '23514' && failure.constraint?.startsWith('fiscal_operation_rules_')) return new FiscalProfileError('FISCAL_OPERATION_RULE_INVALID');
  if (failure.code === '23514' && failure.constraint?.startsWith('fiscal_profile_versions_')) return new FiscalProfileError('FISCAL_PROFILE_INVALID');
  if (failure.hint === 'DZ23_OPERATION_RULE_VERSION_CHAIN') return new FiscalProfileError('FISCAL_OPERATION_RULE_VERSION_CONFLICT');
  return error;
}
