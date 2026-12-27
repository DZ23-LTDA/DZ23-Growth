/**
 * F7-ON-AUTO: a fila do preparo, guardada no banco: um reinício do programa continua de onde parou. Quem ainda não tem emissor vem primeiro, da mais
 * antiga na espera para a mais nova; quem falhou espera a hora dela e volta para o fim. A conferência das prontas usa o tempo que sobra, da mais
 * atrasada para a mais recente. As funções devolvem só ids e fuso, pelo papel do agendador.
 */
import { createHmac } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { DEFAULT_BUSINESS_TIME_ZONE } from '../../../../shared/src/business-date.js';

import type { FinanceCompaniesClient, FinanceWorkerScope } from '../../scheduler/finance-worker.runtime.js';

export interface IssuerTurns {
  /** Sem emissor e na hora de tentar. */
  waiting: FinanceWorkerScope[];
  /** Com emissor e na hora de conferir. */
  ready: FinanceWorkerScope[];
}

/** Muita gente esperando: um aviso só. `due`: é hora dele, e todas já ficaram marcadas como avisadas. */
export interface IssuerLateSummary {
  total: number;
  due: boolean;
  /** O motivo mais comum; `null` = nunca tentada. */
  reason: string | null;
  reasonTotal: number;
  /** Até 10, só ids. */
  companyIds: string[];
}

export interface IssuerQueue {
  /** `vault`: o cofre em uso; empresa cuja chave ainda não foi aberta com ele entra logo. `checks`: quantas prontas, no máximo. `force`: todas, já. */
  next(input: { now: Date; vault: string | null; checks: number; force: boolean }): Promise<IssuerTurns>;
  /** Sem emissor há mais de 1 hora e sem alerta na última hora, pelo motivo que for. */
  late(input: { now: Date; force: boolean }): Promise<FinanceWorkerScope[]>;
  /** `null`: até `above` esperando há mais de 1 hora; vale um aviso por empresa (`late`). */
  lateSummary(input: { now: Date; force: boolean; above: number }): Promise<IssuerLateSummary | null>;
}

/** Quantas empresas por rodada: mais do que cabe no orçamento, e pouco para o banco. */
const WAITING_LIMIT = 500;
const VAULT_LIMIT = 500;
const LATE_LIMIT = 200;

/** Identifica o par de segredos em uso, sem revelar nenhum: mudou, a chave de cada empresa é conferida de novo com ele. */
export function issuerVaultVersion(secret: string, previous?: string): string {
  const mark = (value: string) => createHmac('sha256', value).update('dz23:emissor:cofre').digest('hex').slice(0, 16);
  return previous ? `${mark(secret)}+${mark(previous)}` : mark(secret);
}

const scopeOf = (row: unknown): FinanceWorkerScope => {
  const { tenant_id: tenantId, company_id: companyId, timezone } = row as Record<string, unknown>;
  return { tenantId: String(tenantId), companyId: String(companyId), timeZone: typeof timezone === 'string' && timezone !== '' ? timezone : DEFAULT_BUSINESS_TIME_ZONE };
};

export function postgresIssuerQueue(client: () => FinanceCompaniesClient): IssuerQueue {
  return {
    async next({ now, vault, checks, force }) {
      const at = sql`${now.toISOString()}::timestamptz`;
      await client().execute(sql`SELECT dz23_private.fiscal_issuer_enqueue(${at})`);
      const limit = (value: number) => (force ? sql`NULL::integer` : sql`${value}::integer`);
      const { rows } = await client().execute(sql`SELECT tenant_id, company_id, timezone, waiting FROM dz23_private.fiscal_issuer_queue(
        ${at}, ${vault}::text, ${force}::boolean, ${limit(WAITING_LIMIT)}, ${limit(VAULT_LIMIT)}, ${limit(checks)})`);
      const waits = (row: unknown) => (row as { waiting: unknown }).waiting === true;
      return { waiting: rows.filter(waits).map(scopeOf), ready: rows.filter((row) => !waits(row)).map(scopeOf) };
    },
    async late({ now, force }) {
      const { rows } = await client().execute(sql`SELECT tenant_id, company_id, timezone FROM dz23_private.fiscal_issuer_late(
        ${now.toISOString()}::timestamptz, ${force}::boolean, ${LATE_LIMIT}::integer)`);
      return rows.map(scopeOf);
    },
    async lateSummary({ now, force, above }) {
      const { rows } = await client().execute(sql`SELECT total, due, reason, reason_total, companies FROM dz23_private.fiscal_issuer_late_summary(
        ${now.toISOString()}::timestamptz, ${force}::boolean, ${above}::integer)`);
      const row = rows[0] as { total: number; due: boolean; reason: string | null; reason_total: number; companies: string[] } | undefined;
      return row ? { total: Number(row.total), due: row.due, reason: row.reason, reasonTotal: Number(row.reason_total), companyIds: row.companies } : null;
    },
  };
}
