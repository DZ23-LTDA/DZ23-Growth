import { sql } from 'drizzle-orm';

import { isBusinessBranch } from '../../../shared/src/business-branch.js';

import type { DatabaseService } from '../database/index.js';
import type { MissionId } from '../../../shared/src/onboarding-missions.js';
import type { MissionContext, MissionScope, MissionsRepository } from './missions.service.js';

type FactsRow = {
  legal_name: string | null;
  city: string | null;
  business_branch: string | null;
  branch_confirmed: boolean | null;
  dismissed: unknown;
  active_members: number | string | null;
  pending_invite: boolean;
  has_contact: boolean;
  has_product: boolean;
  has_service: boolean;
  has_pos_sale: boolean;
  has_calendar_event: boolean;
  has_purchase: boolean;
  has_whatsapp: boolean;
};

/**
 * Leitura e gravação das missões (F1-F2), tudo dentro de `withTenantScope` (RLS por empresa; em
 * `pos_sales`, também pelas unidades de negócio do usuário).
 *
 * Registro de demonstração (`data.__demo` = true, gravado pela F3) nunca conta; apagado também não.
 * Cada fato é um EXISTS sobre índice (tenant, company, resource): não lê os registros.
 */
export class PostgresMissionsRepository implements MissionsRepository {
  constructor(private readonly database: DatabaseService) {}

  async loadContext(scope: MissionScope): Promise<MissionContext> {
    const { tenantId, companyId } = scope;
    const result = await this.database.withTenantScope(
      { tenantId, companyId, businessUnitIds: [...scope.businessUnitIds] },
      (transaction) => transaction.execute(sql`
        WITH settings AS (
          SELECT legal_name, city, business_branch,
                 branch_confirmed_at IS NOT NULL AS branch_confirmed,
                 onboarding_state -> 'dismissedMissions' AS dismissed
          FROM public.company_settings
          WHERE tenant_id = ${tenantId} AND company_id = ${companyId} AND deleted_at IS NULL
          LIMIT 1
        ),
        real_records AS (
          SELECT resource, data
          FROM public.workspace_records
          WHERE tenant_id = ${tenantId} AND company_id = ${companyId} AND deleted_at IS NULL
            AND resource IN ('contacts', 'products', 'calendar', 'purchases')
            AND COALESCE(data ->> '__demo', '') <> 'true'
        )
        SELECT
          s.legal_name, s.city, s.business_branch, s.branch_confirmed, s.dismissed,
          (SELECT count(DISTINCT m.user_id) FROM public.company_memberships m
            WHERE m.tenant_id = ${tenantId} AND m.company_id = ${companyId} AND m.status = 'active') AS active_members,
          (EXISTS (SELECT 1 FROM public.company_memberships m
             WHERE m.tenant_id = ${tenantId} AND m.company_id = ${companyId} AND m.status = 'invited')
           OR EXISTS (SELECT 1 FROM public.auth_team_invitations i
             WHERE i.tenant_id = ${tenantId} AND i.company_id = ${companyId} AND i.status = 'pending'
               AND i.expires_at > now() AND i.consumed_at IS NULL AND i.revoked_at IS NULL)) AS pending_invite,
          EXISTS (SELECT 1 FROM real_records r WHERE r.resource = 'contacts') AS has_contact,
          EXISTS (SELECT 1 FROM real_records r WHERE r.resource = 'products'
            AND COALESCE(r.data ->> 'catalogType', '') <> 'service') AS has_product,
          EXISTS (SELECT 1 FROM real_records r WHERE r.resource = 'products'
            AND r.data ->> 'catalogType' = 'service') AS has_service,
          EXISTS (SELECT 1 FROM public.pos_sales p
            WHERE p.tenant_id = ${tenantId} AND p.company_id = ${companyId}
              AND p.status = 'concluida' AND p.deleted_at IS NULL) AS has_pos_sale,
          EXISTS (SELECT 1 FROM real_records r WHERE r.resource = 'calendar') AS has_calendar_event,
          EXISTS (SELECT 1 FROM real_records r WHERE r.resource = 'purchases') AS has_purchase,
          (EXISTS (SELECT 1 FROM public.evolution_tenant_instances e
             WHERE e.tenant_id::text = ${tenantId} AND e.company_id::text = ${companyId}
               AND e.deleted_at IS NULL AND e.connection_state = 'open')
           OR EXISTS (SELECT 1 FROM public.integration_connections c
             WHERE c.tenant_id::text = ${tenantId} AND c.company_id::text = ${companyId}
               AND c.provider_id = 'meta_whatsapp' AND c.status = 'connected')) AS has_whatsapp
        FROM (SELECT 1) AS one
        LEFT JOIN settings s ON true
      `),
    );
    const row = (result.rows as FactsRow[])[0];
    if (!row) throw new Error('ONBOARDING_MISSIONS_FACTS_EMPTY');

    const branch = isBusinessBranch(row.business_branch) && row.branch_confirmed === true ? row.business_branch : undefined;
    const filled = (value: string | null) => typeof value === 'string' && value.trim() !== '';
    return {
      branch,
      dismissed: Array.isArray(row.dismissed) ? row.dismissed.filter((item): item is string => typeof item === 'string') : [],
      facts: {
        companyComplete: branch !== undefined && filled(row.legal_name) && filled(row.city),
        hasTeam: Number(row.active_members ?? 0) > 1 || row.pending_invite === true,
        hasContact: row.has_contact === true,
        hasProduct: row.has_product === true,
        hasService: row.has_service === true,
        hasPosSale: row.has_pos_sale === true,
        hasCalendarEvent: row.has_calendar_event === true,
        hasPurchase: row.has_purchase === true,
        hasWhatsapp: row.has_whatsapp === true,
      },
    };
  }

  /**
   * Uma escrita atômica: o UPDATE recalcula a lista a partir da linha travada, então duas
   * dispensas ao mesmo tempo não se perdem. Sem linha de configurações, cria uma só com o estado.
   */
  async setDismissed(scope: MissionScope & { actorId: string }, id: MissionId, dismissed: boolean): Promise<void> {
    const { tenantId, companyId, actorId } = scope;
    await this.database.withTenantScope({ tenantId, companyId }, async (transaction) => {
      const update = () => transaction.execute(sql`
        UPDATE public.company_settings
        SET onboarding_state = jsonb_set(
              onboarding_state,
              '{dismissedMissions}',
              COALESCE((
                SELECT jsonb_agg(item ORDER BY pos)
                FROM (
                  SELECT item, min(pos) AS pos
                  FROM (
                    SELECT value AS item, ordinality AS pos
                    FROM jsonb_array_elements_text(
                      CASE WHEN jsonb_typeof(onboarding_state -> 'dismissedMissions') = 'array'
                        THEN onboarding_state -> 'dismissedMissions' ELSE '[]'::jsonb END
                    ) WITH ORDINALITY
                    UNION ALL
                    SELECT ${id}::text, 2147483647 WHERE ${dismissed}
                  ) AS items
                  WHERE ${dismissed} OR item <> ${id}::text
                  GROUP BY item
                ) AS unique_items
              ), '[]'::jsonb),
              true),
            updated_by = ${actorId},
            updated_at = now()
        WHERE tenant_id = ${tenantId} AND company_id = ${companyId} AND deleted_at IS NULL
        RETURNING id
      `);

      if ((await update()).rows.length > 0 || !dismissed) return;
      // Empresa ainda sem configurações: cria a linha (outra requisição pode ter criado antes).
      await transaction.execute(sql`
        INSERT INTO public.company_settings (id, tenant_id, company_id, onboarding_state, created_by, updated_by)
        VALUES (gen_random_uuid(), ${tenantId}, ${companyId}, '{}'::jsonb, ${actorId}, ${actorId})
        ON CONFLICT (tenant_id, company_id) WHERE deleted_at IS NULL DO NOTHING
      `);
      if ((await update()).rows.length === 0) throw new Error('ONBOARDING_MISSIONS_WRITE_FAILED');
    });
  }
}
