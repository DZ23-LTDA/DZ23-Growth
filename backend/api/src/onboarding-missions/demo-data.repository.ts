import { sql } from 'drizzle-orm';

import { isBusinessBranch } from '../../../shared/src/business-branch.js';
import { DEMO_RESOURCES } from './demo-fixtures.js';

import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type {
  DemoDataRepository,
  DemoLoadInput,
  DemoLoadResult,
  DemoRemoveResult,
  DemoScope,
  DemoStatus,
  DemoWrittenHook,
} from './demo-data.service.js';

type SettingsRow = { business_branch: string | null; demo_batch_id: string | null };

const demoResources = sql.join(DEMO_RESOURCES.map((resource) => sql`${resource}`), sql`, `);

/**
 * Demonstração no Postgres (F1-F3), tudo dentro de `withTenantScope` da empresa da sessão (RLS:
 * nunca enxerga nem grava em outra empresa). A linha de `company_settings` é travada (FOR UPDATE)
 * antes de ler o lote: duas cargas ao mesmo tempo viram uma carga e um 409.
 *
 * O filtro de remoção é a regra de segurança desta tarefa: `data -> '__demo' = true` (booleano
 * JSON, não o texto "true") E `data ->> '__demoBatchId'` = lote atual E recurso de demonstração.
 * A remoção é lógica (`deleted_at`), como toda exclusão de registro; registro real nunca casa.
 */
export class PostgresDemoDataRepository implements DemoDataRepository {
  constructor(private readonly database: DatabaseService) {}

  async status(scope: DemoScope): Promise<DemoStatus> {
    const { tenantId, companyId } = scope;
    return this.database.withTenantScope({ tenantId, companyId }, async (transaction) => {
      const result = await transaction.execute(sql`
        SELECT s.batch_id,
               (SELECT count(*) FROM public.workspace_records r
                 WHERE r.tenant_id = ${tenantId} AND r.company_id = ${companyId} AND r.deleted_at IS NULL
                   AND r.resource IN (${demoResources})
                   AND r.data -> '__demo' = 'true'::jsonb
                   AND r.data ->> '__demoBatchId' = s.batch_id) AS records
        FROM (
          SELECT NULLIF(onboarding_state ->> 'demoBatchId', '') AS batch_id
          FROM public.company_settings
          WHERE tenant_id = ${tenantId} AND company_id = ${companyId} AND deleted_at IS NULL
          LIMIT 1
        ) AS s
      `);
      const row = (result.rows as Array<{ batch_id: string | null; records: number | string | null }>)[0];
      if (!row?.batch_id) return { loaded: false, records: 0 };
      return { loaded: true, records: Number(row.records ?? 0) };
    });
  }

  async load(scope: DemoScope & { actorId: string }, input: DemoLoadInput, onWritten?: DemoWrittenHook<DemoLoadResult>): Promise<DemoLoadResult | null> {
    const { tenantId, companyId, actorId } = scope;
    return this.database.withTenantScope({ tenantId, companyId }, async (transaction) => {
      // Empresa ainda sem configurações: cria a linha para ter o que travar.
      await transaction.execute(sql`
        INSERT INTO public.company_settings (id, tenant_id, company_id, onboarding_state, created_by, updated_by)
        VALUES (gen_random_uuid(), ${tenantId}, ${companyId}, '{}'::jsonb, ${actorId}, ${actorId})
        ON CONFLICT (tenant_id, company_id) WHERE deleted_at IS NULL DO NOTHING
      `);
      const settings = await this.lockSettings(transaction, scope);
      if (!settings) throw new Error('DEMO_DATA_SETTINGS_MISSING');
      if (settings.demo_batch_id) return null;

      const branch = isBusinessBranch(settings.business_branch) ? settings.business_branch : undefined;
      const fixtures = input.fixturesFor(branch);
      const inserted = await transaction.execute(sql`
        INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by, created_at, updated_at)
        SELECT gen_random_uuid(), ${tenantId}, ${companyId}, item ->> 'resource', item -> 'data', ${actorId}, ${actorId}, now(), now()
        FROM jsonb_array_elements(${JSON.stringify(fixtures)}::jsonb) AS item
        RETURNING id
      `);
      await transaction.execute(sql`
        UPDATE public.company_settings
        SET onboarding_state = jsonb_set(onboarding_state, '{demoBatchId}', to_jsonb(${input.batchId}::text), true),
            updated_by = ${actorId},
            updated_at = now()
        WHERE tenant_id = ${tenantId} AND company_id = ${companyId} AND deleted_at IS NULL
      `);
      const result: DemoLoadResult = { batchId: input.batchId, created: inserted.rows.length, branch: branch ?? null };
      await onWritten?.(result, transaction);
      return result;
    });
  }

  async remove(scope: DemoScope & { actorId: string }, onWritten?: DemoWrittenHook<DemoRemoveResult>): Promise<DemoRemoveResult> {
    const { tenantId, companyId, actorId } = scope;
    return this.database.withTenantScope({ tenantId, companyId }, async (transaction) => {
      const settings = await this.lockSettings(transaction, scope);
      const batchId = settings?.demo_batch_id ?? null;
      if (!batchId) return { batchId: null, removed: 0 };

      const removed = await transaction.execute(sql`
        UPDATE public.workspace_records
        SET deleted_at = now(), updated_by = ${actorId}, updated_at = now()
        WHERE tenant_id = ${tenantId} AND company_id = ${companyId} AND deleted_at IS NULL
          AND resource IN (${demoResources})
          AND data -> '__demo' = 'true'::jsonb
          AND data ->> '__demoBatchId' = ${batchId}
        RETURNING id
      `);
      await transaction.execute(sql`
        UPDATE public.company_settings
        SET onboarding_state = onboarding_state - 'demoBatchId',
            updated_by = ${actorId},
            updated_at = now()
        WHERE tenant_id = ${tenantId} AND company_id = ${companyId} AND deleted_at IS NULL
      `);
      const result: DemoRemoveResult = { batchId, removed: removed.rows.length };
      await onWritten?.(result, transaction);
      return result;
    });
  }

  private async lockSettings(transaction: DatabaseTransaction, scope: DemoScope): Promise<SettingsRow | undefined> {
    const result = await transaction.execute(sql`
      SELECT business_branch, NULLIF(onboarding_state ->> 'demoBatchId', '') AS demo_batch_id
      FROM public.company_settings
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND deleted_at IS NULL
      LIMIT 1
      FOR UPDATE
    `);
    return (result.rows as SettingsRow[])[0];
  }
}
