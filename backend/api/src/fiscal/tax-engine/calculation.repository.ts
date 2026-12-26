/**
 * F4-C1 (ADR-0004 §2.6; migração 20261210000400_f4_regras_e_calculos.sql): snapshot só-inserção do cálculo
 * tributário em `public.fiscal_tax_calculations`.
 *
 * - `inputSha256` = SHA-256 do JSON canônico do insumo (chaves em ordem; instante em ISO 8601 UTC).
 * - Id determinístico: `deterministicUuid('dz23:fiscal-calc:v1', [empresa, inputSha256, knownAt ISO])`. O mesmo insumo
 *   com o mesmo `knownAt` é REPLAY: devolve a linha existente sem gravar outra (clique duplo não duplica). Mesmo id com
 *   resultado diferente → `TAX_CALCULATION_CONFLICT` (nunca sobrescreve).
 * - Total gravado (`totalCents`) = soma das linhas de imposto de todos os itens; o total de cada imposto em
 *   `result.totals` = soma das linhas daquele imposto (o gatilho do banco confere de novo); todo imposto com linha tem
 *   o seu total (FIX-O2). `totalCents` é o total de CONFERÊNCIA do snapshot: soma também as linhas `informative`
 *   (destaque do ano-teste) e as retidas; o que é a recolher/destacado/retido sai das próprias linhas
 *   (`informative`, `withheld`) e dos totais do documento do motor (`documentCents`, `withheldCents`), nunca deste
 *   número (decisão da FIX-O2: uma regra só, igual à do gatilho do banco).
 * - `engineVersion` (`fiscal-engine:v1`) e `roundingRule` (`nbr5891-half-even-v1`) vão no snapshot: recálculo com o
 *   `knownAt` antigo, na mesma versão do motor, dá o mesmo valor.
 *
 * Sem relógio aqui: `knownAt` vem de quem calcula (relógio injetado) e o `created_at` é do banco.
 */

import { createHash } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { MONEY_ROUNDING_RULE_VERSION } from '../../../../shared/src/rounding.js';
import { instantKey, isCalendarDate, isTaxKind } from '../tax-rules/tax-rule.model.js';
import { TaxRuleError } from '../tax-rules/tax-rule.types.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/index.js';
import type { TaxKind } from '../tax-rules/tax-rule.types.js';

export const FISCAL_ENGINE_VERSION = 'fiscal-engine:v1';
/** R27 (plano, 4.6): só quando o cálculo usa regra com efeito novo da Reforma ou soma CBS e IBS por fora. O resto continua v1, com o mesmo hash. */
export const FISCAL_ENGINE_VERSION_REFORM = 'fiscal-engine:v2';
export type FiscalEngineVersion = typeof FISCAL_ENGINE_VERSION | typeof FISCAL_ENGINE_VERSION_REFORM;
export const FISCAL_CALCULATION_ID_INFO = 'dz23:fiscal-calc:v1';
export const FISCAL_ROUNDING_RULE = MONEY_ROUNDING_RULE_VERSION;

export interface TaxCalculationTaxLine {
  taxKind: TaxKind;
  cst: string | null;
  baseCents: number;
  ratePpm: number;
  amountCents: number;
  ruleId: string;
  ruleVersion: number;
  informative: boolean;
  withheld: boolean;
}

export interface TaxCalculationResultSnapshot {
  items: Array<{ itemId: string; taxes: TaxCalculationTaxLine[]; [key: string]: unknown }>;
  totals: Record<string, unknown>;
  [key: string]: unknown;
}

export interface TaxCalculationSnapshot {
  id: string;
  tenantId: string;
  companyId: string;
  establishmentId: string;
  inputSha256: string;
  factDate: string;
  /** Instante de conhecimento (ISO 8601 UTC, milissegundo). */
  knownAt: string;
  engineVersion: string;
  roundingRule: string;
  rules: Array<{ id: string; version: number }>;
  result: TaxCalculationResultSnapshot;
  totalCents: number;
  createdBy: string;
}

export interface TaxCalculationScope {
  tenantId: string;
  companyId: string;
}

/** O que o motor entrega para gravar: o insumo inteiro (vira `inputSha256`) e o resultado. */
export interface TaxCalculationSnapshotInput {
  tenantId: string;
  companyId: string;
  establishmentId: string;
  input: unknown;
  factDate: string;
  knownAt: Date;
  engineVersion: string;
  roundingRule: string;
  rules: Array<{ id: string; version: number }>;
  result: TaxCalculationResultSnapshot;
  totalCents: number;
  createdBy: string;
}

export interface TaxCalculationRepository<Tx = DatabaseTransaction> {
  insert(tx: Tx, snapshot: TaxCalculationSnapshotInput): Promise<{ id: string; replay: boolean }>;
  get(tx: Tx, scope: TaxCalculationScope, id: string): Promise<TaxCalculationSnapshot | null>;
}

/* ------------------------------------------------------------------------------------------------
 * JSON canônico, hash e id
 * ---------------------------------------------------------------------------------------------- */

const invalid = (detail: string) => new TaxRuleError('TAX_CALCULATION_INVALID', detail);

/** JSON canônico: chaves em ordem, `undefined` some, instante em ISO 8601 UTC; recusa número não finito e tipos sem JSON. */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (value instanceof Date) return JSON.stringify(instantKey(value).replace(/(\.\d{3})000Z$/u, '$1Z'));
  switch (typeof value) {
    case 'string': return JSON.stringify(value);
    case 'boolean': return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw invalid('Número não finito no insumo.');
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
      const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
    }
    default:
      throw invalid(`Tipo ${typeof value} não cabe no insumo.`);
  }
}

export function taxInputSha256(input: unknown): string {
  return createHash('sha256').update(canonicalJson(input), 'utf8').digest('hex');
}

/** Instante de conhecimento em ISO 8601 UTC com milissegundo (a forma que entra no id e no banco). */
export function knownAtIso(knownAt: Date): string {
  if (!(knownAt instanceof Date) || Number.isNaN(knownAt.getTime())) throw new TaxRuleError('TAX_KNOWN_AT_INVALID');
  return knownAt.toISOString();
}

export function taxCalculationId(companyId: string, inputSha256: string, knownAt: Date): string {
  return deterministicUuid(FISCAL_CALCULATION_ID_INFO, [companyId, inputSha256, knownAtIso(knownAt)]);
}

/* ------------------------------------------------------------------------------------------------
 * Conferência do snapshot (o gatilho do banco repete a soma)
 * ---------------------------------------------------------------------------------------------- */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const ENGINE = /^fiscal-engine:v[1-9][0-9]{0,3}$/u;
const isSafeInt = (value: unknown, min = 0): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= min;

/** Confere e monta o snapshot (sem gravar). */
export function buildTaxCalculationSnapshot(input: TaxCalculationSnapshotInput): TaxCalculationSnapshot {
  if (!input || typeof input !== 'object') throw invalid('Snapshot ausente.');
  for (const field of ['tenantId', 'companyId', 'createdBy'] as const) {
    const value = input[field];
    if (typeof value !== 'string' || value.trim() === '' || value.length > 200) throw invalid(`${field} ausente.`);
  }
  if (typeof input.establishmentId !== 'string' || !UUID.test(input.establishmentId)) throw invalid('establishmentId inválido.');
  if (!isCalendarDate(input.factDate)) throw new TaxRuleError('TAX_FACT_DATE_INVALID');
  const knownAt = knownAtIso(input.knownAt);
  if (typeof input.engineVersion !== 'string' || !ENGINE.test(input.engineVersion)) throw invalid('engineVersion inválida (fiscal-engine:vN).');
  if (input.roundingRule !== FISCAL_ROUNDING_RULE) throw invalid(`roundingRule deve ser ${FISCAL_ROUNDING_RULE}.`);
  if (!Array.isArray(input.rules) || input.rules.some((rule) => !rule || typeof rule.id !== 'string' || rule.id === '' || !isSafeInt(rule.version, 1))) {
    throw invalid('rules deve listar id e versão de cada regra usada.');
  }
  const ruleKeys = new Set(input.rules.map((rule) => `${rule.id}@${rule.version}`));
  if (ruleKeys.size !== input.rules.length) throw invalid('Regra repetida em rules.');
  const result = input.result;
  if (!result || typeof result !== 'object' || !Array.isArray(result.items) || !result.totals || typeof result.totals !== 'object') {
    throw invalid('result precisa de items e totals.');
  }
  let total = 0n;
  const perKind = new Map<string, bigint>();
  const itemIds = new Set<string>();
  for (const item of result.items) {
    if (!item || typeof item.itemId !== 'string' || item.itemId === '' || !Array.isArray(item.taxes)) throw invalid('Item sem itemId ou sem taxes.');
    if (itemIds.has(item.itemId)) throw invalid('itemId repetido.');
    itemIds.add(item.itemId);
    for (const line of item.taxes) {
      if (!line || !isTaxKind(line.taxKind) || !isSafeInt(line.amountCents) || !isSafeInt(line.baseCents) || !isSafeInt(line.ratePpm)
        || !isSafeInt(line.ruleVersion, 1) || typeof line.ruleId !== 'string' || typeof line.informative !== 'boolean' || typeof line.withheld !== 'boolean') {
        throw invalid(`Linha de imposto inválida no item ${item.itemId}.`);
      }
      if (!ruleKeys.has(`${line.ruleId}@${line.ruleVersion}`)) throw invalid(`A regra ${line.ruleId}@v${line.ruleVersion} não está em rules.`);
      total += BigInt(line.amountCents);
      perKind.set(line.taxKind, (perKind.get(line.taxKind) ?? 0n) + BigInt(line.amountCents));
    }
  }
  if (!isSafeInt(input.totalCents) || BigInt(input.totalCents) !== total) {
    throw invalid(`totalCents (${String(input.totalCents)}) diferente da soma das linhas dos itens (${total}).`);
  }
  for (const [kind, value] of Object.entries(result.totals)) {
    if (!isTaxKind(kind) || !value || typeof value !== 'object') continue;
    const amount = (value as { amountCents?: unknown }).amountCents;
    if (amount === undefined) continue;
    if (!isSafeInt(amount) || BigInt(amount) !== (perKind.get(kind) ?? 0n)) throw invalid(`Total de ${kind} diferente da soma dos itens.`);
  }
  // FIX-O2: todo imposto que tem linha nos itens tem o seu total em `result.totals` (a prova não fica pela metade).
  for (const kind of perKind.keys()) {
    const value = (result.totals as Record<string, unknown>)[kind];
    if (!value || typeof value !== 'object' || (value as { amountCents?: unknown }).amountCents === undefined) {
      throw invalid(`Falta o total de ${kind} em result.totals (o imposto tem linhas nos itens).`);
    }
  }
  const inputSha256 = taxInputSha256(input.input);
  return {
    id: taxCalculationId(input.companyId, inputSha256, input.knownAt),
    tenantId: input.tenantId,
    companyId: input.companyId,
    establishmentId: input.establishmentId.toLowerCase(),
    inputSha256,
    factDate: input.factDate,
    knownAt,
    engineVersion: input.engineVersion,
    roundingRule: input.roundingRule,
    rules: input.rules.map((rule) => ({ id: rule.id, version: rule.version })),
    result: JSON.parse(canonicalJson(result)) as TaxCalculationResultSnapshot,
    totalCents: input.totalCents,
    createdBy: input.createdBy,
  };
}

/** Mesmo conteúdo (para o replay): tudo menos o autor. */
function sameSnapshot(a: TaxCalculationSnapshot, b: TaxCalculationSnapshot): boolean {
  const pick = (snapshot: TaxCalculationSnapshot) => canonicalJson({
    id: snapshot.id, establishmentId: snapshot.establishmentId, inputSha256: snapshot.inputSha256, factDate: snapshot.factDate,
    knownAt: snapshot.knownAt, engineVersion: snapshot.engineVersion, roundingRule: snapshot.roundingRule, rules: snapshot.rules,
    result: snapshot.result, totalCents: snapshot.totalCents,
  });
  return pick(a) === pick(b);
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type Executor = { execute(query: SQL): Promise<{ rows: unknown[] }> };
type Row = {
  id: string; tenant_id: string; company_id: string; establishment_id: string; input_sha256: string; fact_date: string; known_at: string;
  engine_version: string; rounding_rule: string; rules: Array<{ id: string; version: number }>; result: TaxCalculationResultSnapshot;
  total_cents: string | number; created_by: string;
};

const fromRow = (row: Row): TaxCalculationSnapshot => ({
  id: row.id, tenantId: row.tenant_id, companyId: row.company_id, establishmentId: row.establishment_id, inputSha256: row.input_sha256,
  factDate: row.fact_date, knownAt: row.known_at, engineVersion: row.engine_version, roundingRule: row.rounding_rule, rules: row.rules,
  result: row.result, totalCents: Number(row.total_cents), createdBy: row.created_by,
});

const SELECT = sql`SELECT id::text AS id, tenant_id, company_id, establishment_id::text AS establishment_id, input_sha256, fact_date::text AS fact_date,
  pg_catalog.to_char(known_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS known_at, engine_version, rounding_rule, rules, result,
  total_cents::text AS total_cents, created_by FROM public.fiscal_tax_calculations`;

/** Grava na transação de quem chama (já em `withTenantScope`, dz23_app com RLS). */
export class PostgresTaxCalculationRepository implements TaxCalculationRepository<DatabaseTransaction> {
  async insert(tx: DatabaseTransaction, input: TaxCalculationSnapshotInput): Promise<{ id: string; replay: boolean }> {
    const snapshot = buildTaxCalculationSnapshot(input);
    const executor = tx as unknown as Executor;
    const inserted = await executor.execute(sql`
      INSERT INTO public.fiscal_tax_calculations (id, tenant_id, company_id, establishment_id, input_sha256, fact_date, known_at, engine_version,
          rounding_rule, rules, result, total_cents, created_by)
      VALUES (${snapshot.id}::uuid, ${snapshot.tenantId}, ${snapshot.companyId}, ${snapshot.establishmentId}::uuid, ${snapshot.inputSha256},
          ${snapshot.factDate}::date, ${snapshot.knownAt}::timestamptz, ${snapshot.engineVersion}, ${snapshot.roundingRule},
          ${JSON.stringify(snapshot.rules)}::jsonb, ${JSON.stringify(snapshot.result)}::jsonb, ${snapshot.totalCents}, ${snapshot.createdBy})
      ON CONFLICT (id) DO NOTHING
      RETURNING id::text AS id`);
    if (inserted.rows.length > 0) return { id: snapshot.id, replay: false };
    const existing = await this.get(tx, snapshot, snapshot.id);
    if (!existing || !sameSnapshot(existing, snapshot)) throw new TaxRuleError('TAX_CALCULATION_CONFLICT');
    return { id: snapshot.id, replay: true };
  }

  async get(tx: DatabaseTransaction, scope: TaxCalculationScope, id: string): Promise<TaxCalculationSnapshot | null> {
    if (typeof id !== 'string' || !UUID.test(id)) return null;
    const result = await (tx as unknown as Executor).execute(sql`${SELECT}
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid`);
    const row = result.rows[0] as Row | undefined;
    return row ? fromRow(row) : null;
  }
}

/** Em memória (testes e motor puro): mesmas regras de replay e conflito. */
export class InMemoryTaxCalculationRepository implements TaxCalculationRepository<unknown> {
  private readonly rows = new Map<string, TaxCalculationSnapshot>();

  async insert(_tx: unknown, input: TaxCalculationSnapshotInput): Promise<{ id: string; replay: boolean }> {
    const snapshot = buildTaxCalculationSnapshot(input);
    const existing = this.rows.get(snapshot.id);
    if (existing) {
      if (existing.tenantId !== snapshot.tenantId || existing.companyId !== snapshot.companyId || !sameSnapshot(existing, snapshot)) {
        throw new TaxRuleError('TAX_CALCULATION_CONFLICT');
      }
      return { id: snapshot.id, replay: true };
    }
    this.rows.set(snapshot.id, snapshot);
    return { id: snapshot.id, replay: false };
  }

  async get(_tx: unknown, scope: TaxCalculationScope, id: string): Promise<TaxCalculationSnapshot | null> {
    const row = this.rows.get(id);
    return row && row.tenantId === scope.tenantId && row.companyId === scope.companyId ? structuredClone(row) : null;
  }

  size(): number {
    return this.rows.size;
  }
}
