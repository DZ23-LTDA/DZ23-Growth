import { sql } from 'drizzle-orm';

import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { PIX_AUTOMATICO_MANDATE_LEAD_DAYS } from '../../recurring-contracts/contracts.types.js';
import { BillingService } from '../billing.service.js';
import { createBillingPlansFromEnv } from '../plans/billing-plan.catalog.js';
import { BillingRepositoryFactory, InMemoryBillingRepository } from '../repositories/index.js';
import { BillingGenerationGate, PIX_CONFIRM_LEAD_DAYS } from './generation-gate.js';

import type { ConfigService } from '../../config/config.service.js';
import type { DatabaseService } from '../../database/index.js';
import type { GenerationKind, GenerationNotice, GenerationPause, GenerationPauseStore, GenerationScope, RetainedItem } from './generation-gate.js';

const ACTOR = 'sistema:assinatura';
const TITLES: Record<GenerationNotice['kind'], string> = {
  vai_parar: 'A geração automática vai parar', parou: 'A geração automática parou', voltou: 'Confira o que deixou de ser gerado',
  pendente: 'Há geração automática esperando a sua decisão', pix_prazo: 'Pix Automático com prazo para confirmar',
};

type PauseRow = { id: string; paused_at: Date | string; resumed_at: Date | string | null; resumed_on: string | null; confirmed_items: string[] };
const toPause = (row: PauseRow): GenerationPause => ({
  id: row.id, pausedAt: new Date(row.paused_at).toISOString(), resumedAt: row.resumed_at ? new Date(row.resumed_at).toISOString() : null,
  resumedOn: row.resumed_on, confirmedItems: row.confirmed_items,
});
const COLUMNS = sql`id::text AS id, paused_at, resumed_at, resumed_on::text AS resumed_on, confirmed_items`;

/** Tudo na transação da empresa (RLS por inquilino e empresa). */
export class PostgresGenerationPauses implements GenerationPauseStore {
  constructor(private readonly database: DatabaseService) {}

  private async rows<T>(scope: GenerationScope, statement: ReturnType<typeof sql>): Promise<T[]> {
    return (await this.database.withTenantScope(scope, (tx) => tx.execute(statement))).rows as T[];
  }

  async latest(scope: GenerationScope): Promise<GenerationPause | undefined> {
    const [row] = await this.rows<PauseRow>(scope, sql`
      SELECT ${COLUMNS} FROM public.billing_generation_pauses
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} ORDER BY paused_at DESC, id LIMIT 1`);
    return row && toPause(row);
  }

  async hasSources(scope: GenerationScope): Promise<boolean> {
    const own = sql`tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}`;
    const [row] = await this.rows<{ found: boolean }>(scope, sql`
      SELECT EXISTS (SELECT 1 FROM public.sales_contracts WHERE ${own} AND status = 'ativo' AND deleted_at IS NULL)
        OR EXISTS (SELECT 1 FROM public.fin_recurrences WHERE ${own} AND status = 'ativa')
        OR EXISTS (SELECT 1 FROM public.fin_pix_mandates WHERE ${own} AND status = 'ativa') AS found`);
    return row?.found === true;
  }

  /** Duas rotinas ao mesmo tempo: o índice único deixa uma pausa aberta só. */
  async open(scope: GenerationScope, now: Date): Promise<GenerationPause> {
    await this.rows(scope, sql`
      INSERT INTO public.billing_generation_pauses (tenant_id, company_id, paused_at, updated_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${now.toISOString()}::timestamptz, ${ACTOR})
      ON CONFLICT (tenant_id, company_id) WHERE resumed_at IS NULL DO NOTHING`);
    return (await this.latest(scope))!;
  }

  async resume(scope: GenerationScope, id: string, input: { now: Date; today: string }): Promise<GenerationPause> {
    await this.rows(scope, sql`
      UPDATE public.billing_generation_pauses
      SET resumed_at = ${input.now.toISOString()}::timestamptz, resumed_on = ${input.today}::date, updated_at = now(), updated_by = ${ACTOR}
      WHERE id = ${id}::uuid AND resumed_at IS NULL`);
    return (await this.latest(scope))!;
  }

  async confirm(scope: GenerationScope, id: string, keys: readonly string[], actorId: string): Promise<void> {
    await this.rows(scope, sql`
      UPDATE public.billing_generation_pauses
      SET confirmed_items = ARRAY(SELECT DISTINCT item FROM pg_catalog.unnest(confirmed_items || ARRAY[${sql.join(keys.map((key) => sql`${key}`), sql`, `)}]::text[]) AS item ORDER BY item),
        updated_at = now(), updated_by = ${actorId}
      WHERE id = ${id}::uuid AND resumed_at IS NOT NULL`);
  }

  async notify(scope: GenerationScope, notice: GenerationNotice, now: Date): Promise<void> {
    const id = deterministicUuid('dz23:aviso-assinatura:v1', [scope.tenantId, scope.companyId, notice.kind, notice.key]);
    const data = { type: 'assinatura_aviso', kind: notice.kind, title: TITLES[notice.kind], description: notice.message, status: 'open', priority: 'alta', source: 'assinatura' };
    await this.rows(scope, sql`
      INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by, created_at, updated_at)
      VALUES (${id}::uuid, ${scope.tenantId}, ${scope.companyId}, 'tasks',
        ${JSON.stringify(data)}::jsonb || pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object('ownerId', (
          SELECT user_id FROM public.company_memberships
          WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND status = 'active' AND role IN ('owner', 'company_owner', 'tenant_owner')
          ORDER BY created_at, id LIMIT 1))),
        ${ACTOR}, ${ACTOR}, ${now.toISOString()}::timestamptz, ${now.toISOString()}::timestamptz)
      ON CONFLICT (id) DO NOTHING`);
  }

  async overdue(scope: GenerationScope, input: { until: string; today: string; createdBefore?: string | undefined }): Promise<RetainedItem[]> {
    const own = (table: string) => sql`${sql.raw(table)}.tenant_id = ${scope.tenantId} AND ${sql.raw(table)}.company_id = ${scope.companyId}`;
    const existed = (table: string) => (input.createdBefore ? sql`AND ${sql.raw(table)}.created_at < ${input.createdBefore}::timestamptz` : sql``);
    const mandate = sql`EXISTS (SELECT 1 FROM public.fin_pix_mandates AS m WHERE ${own('m')} AND m.contract_id = c.id AND m.status = 'ativa')`;
    const rows = await this.rows<{ kind: GenerationKind; id: string; label: string; due_date: string }>(scope, sql`
      SELECT 'contrato' AS kind, c.id::text AS id, 'Contrato nº ' || c.number AS label, c.next_billing_date::text AS due_date
        FROM public.sales_contracts AS c
       WHERE ${own('c')} AND c.deleted_at IS NULL AND c.status = 'ativo' ${existed('c')}
         AND c.next_billing_date - CASE WHEN ${mandate} THEN GREATEST(c.generate_days_before, ${PIX_AUTOMATICO_MANDATE_LEAD_DAYS}::integer) ELSE c.generate_days_before END <= ${input.until}::date
      UNION ALL
      SELECT 'recorrencia', r.id::text, r.description, r.next_date::text
        FROM public.fin_recurrences AS r
       WHERE ${own('r')} AND r.status = 'ativa' ${existed('r')} AND r.next_date - r.generate_days_before <= ${input.until}::date
      UNION ALL
      SELECT 'pix_automatico', c.id::text, 'Pix Automático do contrato nº ' || c.number, min(i.due_date)::text
        FROM public.sales_contracts AS c
        JOIN public.sales_documents AS s ON ${own('s')} AND s.contract_id = c.id
        JOIN public.fin_documents AS d ON ${own('d')} AND d.origin_ref = s.id::text AND d.origin IN ('venda', 'contrato') AND d.direction = 'receber' AND d.status = 'ativo'
        JOIN public.fin_installments AS i ON ${own('i')} AND i.document_id = d.id AND i.status IN ('aberta', 'parcial') AND i.amount_cents > i.paid_cents ${existed('i')}
       WHERE ${own('c')} AND ${mandate} AND i.due_date BETWEEN ${input.today}::date + ${PIX_CONFIRM_LEAD_DAYS}::integer AND ${input.until}::date + 10
         AND NOT EXISTS (SELECT 1 FROM public.fin_charges AS h WHERE ${own('h')} AND h.installment_id = i.id AND h.status NOT IN ('cancelada', 'expirada'))
       GROUP BY c.id, c.number
      ORDER BY due_date, label
      LIMIT 500`);
    return rows.map((row) => ({ kind: row.kind, id: row.id, label: row.label, dueDate: row.due_date }));
  }
}

/** A porta no worker (sem o Fastify): a mesma assinatura da API, com o banco do worker. */
export function workerGenerationGate(config: ConfigService, database: DatabaseService): BillingGenerationGate {
  const billing = new BillingService(new BillingRepositoryFactory(config, database, {
    fallbackRepository: new InMemoryBillingRepository({ plans: createBillingPlansFromEnv(config.env) }),
  }));
  return new BillingGenerationGate({ licenses: billing.licenses, pauses: new PostgresGenerationPauses(database) });
}
