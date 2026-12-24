import { sql } from 'drizzle-orm';

import { isBusinessBranch } from '../../../shared/src/business-branch.js';
import { posConsumerPartyId } from '../pos/pos-sales.bridge.js';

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
  has_quote: boolean;
  has_sale: boolean;
  disabled_modules: unknown;
  has_pos_sale: boolean;
  has_calendar_event: boolean;
  has_purchase: boolean;
  has_whatsapp: boolean;
  has_bank_account: boolean;
  has_statement_import: boolean;
  has_reconciliation: boolean;
  has_charge: boolean;
  has_fiscal_setup: boolean;
  has_stock_setup?: boolean;
  has_purchase_entry?: boolean;
  has_shift?: boolean;
  has_service_order?: boolean;
  has_report_view?: boolean;
};

/**
 * Leitura e gravação das missões (F1-F2), tudo dentro de `withTenantScope` (RLS por empresa; em
 * `pos_sales`, também pelas unidades de negócio do usuário).
 *
 * F2-I1: cliente (pessoa com papel de cliente), produto, serviço, orçamento e venda contam no domínio
 * novo (`parties`, `catalog_items`, `sales_documents`); compromisso e compra seguem nos registros.
 * Demonstração (`is_demo` no domínio novo, `data.__demo` nos registros) nunca conta; apagado também não.
 * Cada fato é um EXISTS sobre índice (tenant, company, ...): não lê os registros. Os módulos
 * desligados (`module_state` com `enabled: false`) tiram a missão do total no serviço.
 * F3-FIX11 (junção da I8): conta bancária ativa, extrato importado (qualquer origem: OFX, CSV, PDF conferido, Open
 * Finance), conciliação não ignorada e não desfeita, cobrança que chegou ao provedor (nem 'criando' nem 'falhou').
 * As tabelas `fin_*` não têm demonstração; o RLS por empresa vale (sem escopo de conta: o fato é da empresa).
 * F4-PEND-SRV (I7): emissão configurada = emissor fiscal com conexão validada (open_notas_br ou Focus) E certificado A1 ativo
 * (o último de um estabelecimento ativo, sem remoção e dentro da validade), como a guarda da emissão o enxerga.
 * FIX-O7 (P-a): compra = pedido de compra da F5 (`purchase_orders`, qualquer situação; a tabela não tem demonstração).
 * Junção O9 (F5-L1): o JSON antigo (`workspace_records`, recursos `calendar` e `purchases`) deixou de contar: a L1 migrou os
 * pedidos abertos e a agenda e recusa escrita nesses recursos. Compromisso = agendamento da agenda tipada (`appointments`,
 * qualquer situação; sem demonstração; RLS também pela unidade do usuário); compra = pedido de compra.
 * F5-H3: estoque = há saldo em algum depósito (`inventory_location_balances.on_hand > 0`) ou um saldo inicial já foi lançado
 * (movimento `opening_balance`); entrada de compra = recebimento confirmado (`purchase_receipts`); turno = qualquer turno não
 * apagado (`pos_cash_registers`, RLS também pelas unidades do usuário); OS = qualquer ordem (`service_orders`). Nenhuma dessas
 * tabelas tem demonstração; cada fato é um EXISTS sobre índice da empresa.
 * F6-J1: visão de relatório = qualquer visão salva da empresa que não foi apagada (`report_saved_views.archived_at`); aqui sai só o
 * sim ou não, nunca o nome nem de quem é a visão.
 * J2-D17: o que o sistema cria sozinho não conta. Conta do banco = conta ativa que não é caixa (`kind <> 'caixa'`): toda empresa
 * nasce com a "Caixa da empresa" dos padrões do financeiro, e dinheiro em caixa não é conta de banco. Contato = não vale o
 * "Consumidor final", que o PDV cria na primeira venda sem cliente (id fixo por empresa, `posConsumerPartyId`).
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
          EXISTS (SELECT 1 FROM public.parties p
            WHERE p.tenant_id = ${tenantId} AND p.company_id = ${companyId} AND p.deleted_at IS NULL
              AND NOT p.is_demo AND 'customer' = ANY(p.roles) AND p.id <> ${posConsumerPartyId({ tenantId, companyId })}::uuid) AS has_contact,
          EXISTS (SELECT 1 FROM public.catalog_items i
            WHERE i.tenant_id = ${tenantId} AND i.company_id = ${companyId} AND i.deleted_at IS NULL
              AND NOT i.is_demo AND i.type <> 'servico') AS has_product,
          EXISTS (SELECT 1 FROM public.catalog_items i
            WHERE i.tenant_id = ${tenantId} AND i.company_id = ${companyId} AND i.deleted_at IS NULL
              AND NOT i.is_demo AND i.type = 'servico') AS has_service,
          EXISTS (SELECT 1 FROM public.sales_documents d
            WHERE d.tenant_id = ${tenantId} AND d.company_id = ${companyId} AND d.deleted_at IS NULL
              AND NOT d.is_demo AND d.kind = 'orcamento') AS has_quote,
          EXISTS (SELECT 1 FROM public.sales_documents d
            WHERE d.tenant_id = ${tenantId} AND d.company_id = ${companyId} AND d.deleted_at IS NULL
              AND NOT d.is_demo AND d.kind = 'venda' AND d.status = 'confirmada') AS has_sale,
          (SELECT COALESCE(jsonb_agg(DISTINCT m.data ->> 'moduleId'), '[]'::jsonb) FROM public.workspace_records m
            WHERE m.tenant_id = ${tenantId} AND m.company_id = ${companyId} AND m.deleted_at IS NULL
              AND m.resource = 'modules' AND m.data ->> 'recordType' = 'module_state'
              AND m.data -> 'enabled' = 'false'::jsonb AND m.data ->> 'moduleId' IS NOT NULL) AS disabled_modules,
          EXISTS (SELECT 1 FROM public.pos_sales p
            WHERE p.tenant_id = ${tenantId} AND p.company_id = ${companyId}
              AND p.status = 'concluida' AND p.deleted_at IS NULL) AS has_pos_sale,
          EXISTS (SELECT 1 FROM public.appointments ap
            WHERE ap.tenant_id = ${tenantId} AND ap.company_id = ${companyId}) AS has_calendar_event,
          EXISTS (SELECT 1 FROM public.purchase_orders po
            WHERE po.tenant_id = ${tenantId} AND po.company_id = ${companyId}) AS has_purchase,
          (EXISTS (SELECT 1 FROM public.evolution_tenant_instances e
             WHERE e.tenant_id::text = ${tenantId} AND e.company_id::text = ${companyId}
               AND e.deleted_at IS NULL AND e.connection_state = 'open')
           OR EXISTS (SELECT 1 FROM public.integration_connections c
             WHERE c.tenant_id::text = ${tenantId} AND c.company_id::text = ${companyId}
               AND c.provider_id = 'meta_whatsapp' AND c.status = 'connected')) AS has_whatsapp,
          EXISTS (SELECT 1 FROM public.fin_bank_accounts a
            WHERE a.tenant_id = ${tenantId} AND a.company_id = ${companyId} AND a.active AND a.kind <> 'caixa') AS has_bank_account,
          EXISTS (SELECT 1 FROM public.fin_statement_imports s
            WHERE s.tenant_id = ${tenantId} AND s.company_id = ${companyId}) AS has_statement_import,
          EXISTS (SELECT 1 FROM public.fin_reconciliations r
            WHERE r.tenant_id = ${tenantId} AND r.company_id = ${companyId} AND r.kind <> 'ignorada'
              AND NOT EXISTS (SELECT 1 FROM public.fin_reconciliation_undos u
                WHERE u.tenant_id = r.tenant_id AND u.company_id = r.company_id AND u.reconciliation_id = r.id)) AS has_reconciliation,
          EXISTS (SELECT 1 FROM public.fin_charges c
            WHERE c.tenant_id = ${tenantId} AND c.company_id = ${companyId}
              AND c.status NOT IN ('criando', 'falhou')) AS has_charge,
          (EXISTS (SELECT 1 FROM public.integration_connections ic
             WHERE ic.tenant_id::text = ${tenantId} AND ic.company_id::text = ${companyId}
               AND ic.provider_id IN ('open_notas_br', 'focus_nfe') AND ic.status = 'connected')
           AND EXISTS (SELECT 1 FROM (
               SELECT DISTINCT ON (fc.establishment_id) fc.id, fc.establishment_id, fc.not_after
                 FROM public.fiscal_certificates fc
                WHERE fc.tenant_id = ${tenantId} AND fc.company_id = ${companyId}
                ORDER BY fc.establishment_id, fc.created_at DESC, fc.id DESC) AS latest
             JOIN public.company_establishments e
               ON e.tenant_id = ${tenantId} AND e.company_id = ${companyId} AND e.id = latest.establishment_id AND e.active
             WHERE latest.not_after > now()
               AND NOT EXISTS (SELECT 1 FROM public.fiscal_certificate_removals r
                 WHERE r.tenant_id = ${tenantId} AND r.company_id = ${companyId} AND r.certificate_id = latest.id))) AS has_fiscal_setup,
          (EXISTS (SELECT 1 FROM public.inventory_location_balances b
             WHERE b.tenant_id = ${tenantId} AND b.company_id = ${companyId} AND b.on_hand > 0)
           OR EXISTS (SELECT 1 FROM public.inventory_stock_movements sm
             WHERE sm.tenant_id = ${tenantId} AND sm.company_id = ${companyId} AND sm.movement_type = 'opening_balance')) AS has_stock_setup,
          EXISTS (SELECT 1 FROM public.purchase_receipts pr
            WHERE pr.tenant_id = ${tenantId} AND pr.company_id = ${companyId} AND pr.status = 'confirmado') AS has_purchase_entry,
          EXISTS (SELECT 1 FROM public.pos_cash_registers cr
            WHERE cr.tenant_id = ${tenantId} AND cr.company_id = ${companyId} AND cr.deleted_at IS NULL) AS has_shift,
          EXISTS (SELECT 1 FROM public.service_orders so
            WHERE so.tenant_id = ${tenantId} AND so.company_id = ${companyId}) AS has_service_order,
          EXISTS (SELECT 1 FROM public.report_saved_views rv
            WHERE rv.tenant_id = ${tenantId} AND rv.company_id = ${companyId} AND rv.archived_at IS NULL) AS has_report_view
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
      disabledModules: Array.isArray(row.disabled_modules) ? row.disabled_modules.filter((item): item is string => typeof item === 'string') : [],
      facts: {
        companyComplete: branch !== undefined && filled(row.legal_name) && filled(row.city),
        hasTeam: Number(row.active_members ?? 0) > 1 || row.pending_invite === true,
        hasContact: row.has_contact === true,
        hasProduct: row.has_product === true,
        hasService: row.has_service === true,
        hasQuote: row.has_quote === true,
        hasSale: row.has_sale === true,
        hasPosSale: row.has_pos_sale === true,
        hasCalendarEvent: row.has_calendar_event === true,
        hasPurchase: row.has_purchase === true,
        hasWhatsapp: row.has_whatsapp === true,
        hasBankAccount: row.has_bank_account === true,
        hasStatementImport: row.has_statement_import === true,
        hasReconciliation: row.has_reconciliation === true,
        hasCharge: row.has_charge === true,
        hasFiscalSetup: row.has_fiscal_setup === true,
        hasStockSetup: row.has_stock_setup === true,
        hasPurchaseEntry: row.has_purchase_entry === true,
        hasShift: row.has_shift === true,
        hasServiceOrder: row.has_service_order === true,
        hasReportView: row.has_report_view === true,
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
