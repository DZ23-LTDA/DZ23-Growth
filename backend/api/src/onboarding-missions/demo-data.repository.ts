import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { isBusinessBranch } from '../../../shared/src/business-branch.js';
import { companyTimeZoneSql } from '../companies/business-time-zone.js';
import { crmIdempotentId } from '../crm/crm.service.js';
import { CRM_DEFAULT_PIPELINE_NAME, CRM_DEFAULT_STAGES } from '../crm/crm.types.js';
import { DEMO_WORKSPACE_RESOURCES } from './demo-fixtures.js';

import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { DemoFixture, DemoQuoteLine } from './demo-fixtures.js';
import type {
  DemoDataRepository,
  DemoLoadInput,
  DemoLoadResult,
  DemoRemoveResult,
  DemoScope,
  DemoStatus,
  DemoWrittenHook,
} from './demo-data.service.js';

type SettingsRow = { business_branch: string | null; demo_batch_id: string | null; demo_records: unknown };

/** Tabelas do domínio novo que recebem demonstração (F2-I1), na ordem de remoção (dependentes antes). */
const DEMO_TABLES = ['sales_documents', 'crm_opportunities', 'catalog_items', 'parties'] as const;
type DemoTable = (typeof DEMO_TABLES)[number];
type DemoRecords = Record<DemoTable, string[]>;

/**
 * Recursos dos registros genéricos que a remoção alcança: os de hoje (tarefas), os compromissos de lote carregado antes da
 * F5-L1 (o banco aceita só a remoção lógica de linha de demonstração) e os da F1 (clientes, produtos e oportunidades), para
 * um lote carregado antes da F2 sair inteiro.
 */
const REMOVABLE_WORKSPACE_RESOURCES = ['contacts', 'products', 'deals', 'calendar', ...DEMO_WORKSPACE_RESOURCES] as const;
const removableResources = sql.join(REMOVABLE_WORKSPACE_RESOURCES.map((resource) => sql`${resource}`), sql`, `);

/** Ator técnico do funil padrão: o mesmo do CrmService (id derivado igual ao que ele criaria). */
const CRM_SYSTEM_ACTOR = 'system:crm';

/**
 * Demonstração no Postgres (F1-F3; F2-I1 no domínio novo), tudo dentro de `withTenantScope` da
 * empresa da sessão (RLS: nunca enxerga nem grava em outra empresa). A linha de `company_settings`
 * é travada (FOR UPDATE) antes de ler o lote: duas cargas ao mesmo tempo viram uma carga e um 409.
 *
 * Lote removível:
 *   - domínio novo (pessoas, itens, oportunidades, orçamentos): gravados com `is_demo = true` e os ids
 *     guardados em `onboarding_state.demoRecords`; a remoção apaga (lógico, `deleted_at`) SÓ esses ids
 *     E com `is_demo = true` — registro real nunca casa (o `is_demo` não muda pela API);
 *   - registros genéricos (tarefas, compromissos): `data -> '__demo' = true` E `__demoBatchId` = lote.
 * Orçamento consome número da sequência de orçamentos (a numeração só avança; o número fica usado).
 * Nada de venda, título a receber, comissão ou movimento de estoque (F3-C4: a demonstração continua sem
 * título no razão; se um dia criar, marca `legacy_source = 'demo'`, que a conferência de "em uso" ignora).
 * F2-FIX16: orçamento de demonstração já travado (convertido, recusado, decidido pelo link) sai pela
 * exceção fechada do gatilho (chave local `dz23.demo_removal`, só para `is_demo`); pessoa e item de
 * demonstração que um registro real passou a usar FICAM, e a resposta diz quantos (`kept`).
 */
export class PostgresDemoDataRepository implements DemoDataRepository {
  constructor(private readonly database: DatabaseService) {}

  async status(scope: DemoScope): Promise<DemoStatus> {
    const { tenantId, companyId } = scope;
    return this.database.withTenantScope({ tenantId, companyId }, async (transaction) => {
      const settings = await this.readSettings(transaction, scope, false);
      if (!settings?.demo_batch_id) return { loaded: false, records: 0 };
      return { loaded: true, records: await this.countAlive(transaction, scope, settings.demo_batch_id, demoRecordsOf(settings.demo_records)) };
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
      const settings = await this.readSettings(transaction, scope, true);
      if (!settings) throw new Error('DEMO_DATA_SETTINGS_MISSING');
      if (settings.demo_batch_id) return null;

      const branch = isBusinessBranch(settings.business_branch) ? settings.business_branch : undefined;
      const fixtures = input.fixturesFor(branch);
      const writer = new DemoWriter(transaction, scope, input.batchId);
      const created = await writer.write(fixtures);

      await transaction.execute(sql`
        UPDATE public.company_settings
        SET onboarding_state = onboarding_state
              || jsonb_build_object('demoBatchId', ${input.batchId}::text, 'demoRecords', ${JSON.stringify(writer.records)}::jsonb),
            updated_by = ${actorId},
            updated_at = now()
        WHERE tenant_id = ${tenantId} AND company_id = ${companyId} AND deleted_at IS NULL
      `);
      const result: DemoLoadResult = { batchId: input.batchId, created, branch: branch ?? null };
      await onWritten?.(result, transaction);
      return result;
    });
  }

  async remove(scope: DemoScope & { actorId: string }, onWritten?: DemoWrittenHook<DemoRemoveResult>): Promise<DemoRemoveResult> {
    const { tenantId, companyId, actorId } = scope;
    return this.database.withTenantScope({ tenantId, companyId }, async (transaction) => {
      const settings = await this.readSettings(transaction, scope, true);
      const batchId = settings?.demo_batch_id ?? null;
      if (!batchId) return { batchId: null, removed: 0 };

      const records = demoRecordsOf(settings?.demo_records);
      let removed = 0;
      let kept = 0;
      for (const table of DEMO_TABLES) {
        if (records[table].length === 0) continue;
        if (table === 'catalog_items' || table === 'parties') {
          const outcome = await this.removeUnused(transaction, scope, table, records[table]);
          removed += outcome.removed;
          kept += outcome.kept;
          continue;
        }
        // F2-FIX16 (I-4): orçamento de demonstração convertido, recusado ou decidido pelo link fica travado;
        // a chave local da transação libera só a remoção lógica de documento `is_demo` (gatilho
        // sales_document_guard, 20261202003200) e é desligada logo depois.
        if (table === 'sales_documents') await transaction.execute(sql`SELECT pg_catalog.set_config('dz23.demo_removal', 'on', true)`);
        const rows = await transaction.execute(sql`
          UPDATE ${sql.raw(`public.${table}`)}
          SET deleted_at = now(), updated_by = ${actorId}, updated_at = now()
          WHERE tenant_id = ${tenantId} AND company_id = ${companyId} AND deleted_at IS NULL
            AND is_demo AND id = ANY(${uuidArray(records[table])})
          RETURNING id
        `);
        if (table === 'sales_documents') await transaction.execute(sql`SELECT pg_catalog.set_config('dz23.demo_removal', '', true)`);
        removed += rows.rows.length;
      }
      const workspace = await transaction.execute(sql`
        UPDATE public.workspace_records
        SET deleted_at = now(), updated_by = ${actorId}, updated_at = now()
        WHERE tenant_id = ${tenantId} AND company_id = ${companyId} AND deleted_at IS NULL
          AND resource IN (${removableResources})
          AND data -> '__demo' = 'true'::jsonb
          AND data ->> '__demoBatchId' = ${batchId}
        RETURNING id
      `);
      removed += workspace.rows.length;
      await transaction.execute(sql`
        UPDATE public.company_settings
        SET onboarding_state = onboarding_state - 'demoBatchId' - 'demoRecords',
            updated_by = ${actorId},
            updated_at = now()
        WHERE tenant_id = ${tenantId} AND company_id = ${companyId} AND deleted_at IS NULL
      `);
      const result: DemoRemoveResult = { batchId, removed, kept };
      await onWritten?.(result, transaction);
      return result;
    });
  }

  /**
   * F2-FIX16 (I-4): pessoa ou item de demonstração que um registro REAL (não demonstração, não excluído)
   * passou a usar fica — venda, pedido, orçamento, contrato, oportunidade, título do Financeiro (pessoa;
   * F3-C4: o título do RAZÃO, `fin_documents.party_id`, em qualquer situação, menos o de demonstração);
   * linha de documento, item de contrato, tabela de preço ou kit (item). F2-FIX18: também saldo de
   * estoque (inventory_item_stock, do item ou de variação dele — a linha não se exclui) e regra de
   * comissão viva do item: são as outras FKs para catalog_items. F2-FIX19 (DeepSeek): o saldo de uma
   * VARIAÇÃO do item conta explicitamente (variant_id de variação do item ou product_id da variação), não só
   * por a FK composta obrigar item_id = item pai. As linhas do lote são travadas
   * (FOR UPDATE) antes da conferência: quem está gravando uma venda com elas segura a trava da FK
   * (FOR KEY SHARE) e a conferência espera o commit e enxerga a venda nova (sem corrida).
   */
  private async removeUnused(transaction: DatabaseTransaction, scope: DemoScope & { actorId: string }, table: 'catalog_items' | 'parties', ids: readonly string[]): Promise<{ removed: number; kept: number }> {
    const { tenantId, companyId, actorId } = scope;
    const locked = await transaction.execute(sql`
      SELECT id FROM ${sql.raw(`public.${table}`)}
      WHERE tenant_id = ${tenantId} AND company_id = ${companyId} AND deleted_at IS NULL AND is_demo AND id = ANY(${uuidArray(ids)})
      ORDER BY id
      FOR UPDATE
    `);
    if (locked.rows.length === 0) return { removed: 0, kept: 0 };
    const unused = table === 'parties'
      ? sql`NOT EXISTS (SELECT 1 FROM public.sales_documents d WHERE d.tenant_id = t.tenant_id AND d.company_id = t.company_id AND d.party_id = t.id AND d.deleted_at IS NULL AND NOT d.is_demo)
          AND NOT EXISTS (SELECT 1 FROM public.sales_contracts c WHERE c.tenant_id = t.tenant_id AND c.company_id = t.company_id AND c.party_id = t.id AND c.deleted_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM public.crm_opportunities o WHERE o.tenant_id = t.tenant_id AND o.company_id = t.company_id AND o.party_id = t.id AND o.deleted_at IS NULL AND NOT o.is_demo)
          AND NOT EXISTS (SELECT 1 FROM public.fin_documents f WHERE f.tenant_id = t.tenant_id AND f.company_id = t.company_id AND f.party_id = t.id
                           AND f.legacy_source IS DISTINCT FROM 'demo')`
      : sql`NOT EXISTS (SELECT 1 FROM public.sales_document_items i JOIN public.sales_documents d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
                         WHERE i.tenant_id = t.tenant_id AND i.company_id = t.company_id AND i.item_id = t.id AND d.deleted_at IS NULL AND NOT d.is_demo)
          AND NOT EXISTS (SELECT 1 FROM public.sales_contract_items ci JOIN public.sales_contracts c ON c.tenant_id = ci.tenant_id AND c.company_id = ci.company_id AND c.id = ci.contract_id
                         WHERE ci.tenant_id = t.tenant_id AND ci.company_id = t.company_id AND ci.item_id = t.id AND c.deleted_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM public.price_list_items p WHERE p.tenant_id = t.tenant_id AND p.company_id = t.company_id AND p.item_id = t.id)
          AND NOT EXISTS (SELECT 1 FROM public.catalog_kit_components k JOIN public.catalog_items kit ON kit.tenant_id = k.tenant_id AND kit.company_id = k.company_id AND kit.id = k.kit_item_id
                         WHERE k.tenant_id = t.tenant_id AND k.company_id = t.company_id AND k.component_item_id = t.id AND k.deleted_at IS NULL
                           AND kit.deleted_at IS NULL AND NOT kit.is_demo)
          AND NOT EXISTS (SELECT 1 FROM public.inventory_item_stock s WHERE s.tenant_id = t.tenant_id AND s.company_id = t.company_id
                           AND (s.item_id = t.id OR s.product_id = t.id
                             OR s.variant_id IN (SELECT v.id FROM public.catalog_item_variants v
                                                  WHERE v.tenant_id = t.tenant_id AND v.company_id = t.company_id AND v.item_id = t.id)))
          AND NOT EXISTS (SELECT 1 FROM public.commission_rules r WHERE r.tenant_id = t.tenant_id AND r.company_id = t.company_id AND r.item_id = t.id AND r.deleted_at IS NULL)`;
    const removed = await transaction.execute(sql`
      UPDATE ${sql.raw(`public.${table}`)} AS t
      SET deleted_at = now(), updated_by = ${actorId}, updated_at = now()
      WHERE t.tenant_id = ${tenantId} AND t.company_id = ${companyId} AND t.deleted_at IS NULL AND t.is_demo
        AND t.id = ANY(${uuidArray(ids)}) AND ${unused}
      RETURNING t.id
    `);
    return { removed: removed.rows.length, kept: locked.rows.length - removed.rows.length };
  }

  private async readSettings(transaction: DatabaseTransaction, scope: DemoScope, lock: boolean): Promise<SettingsRow | undefined> {
    const result = await transaction.execute(sql`
      SELECT business_branch, NULLIF(onboarding_state ->> 'demoBatchId', '') AS demo_batch_id, onboarding_state -> 'demoRecords' AS demo_records
      FROM public.company_settings
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND deleted_at IS NULL
      LIMIT 1
      ${lock ? sql`FOR UPDATE` : sql``}
    `);
    return (result.rows as SettingsRow[])[0];
  }

  private async countAlive(transaction: DatabaseTransaction, scope: DemoScope, batchId: string, records: DemoRecords): Promise<number> {
    const { tenantId, companyId } = scope;
    const counts = DEMO_TABLES.map((table) => sql`(SELECT count(*) FROM ${sql.raw(`public.${table}`)}
      WHERE tenant_id = ${tenantId} AND company_id = ${companyId} AND deleted_at IS NULL AND is_demo
        AND id = ANY(${uuidArray(records[table])}))`);
    const result = await transaction.execute(sql`
      SELECT ${sql.join(counts, sql` + `)} + (SELECT count(*) FROM public.workspace_records r
        WHERE r.tenant_id = ${tenantId} AND r.company_id = ${companyId} AND r.deleted_at IS NULL
          AND r.resource IN (${removableResources})
          AND r.data -> '__demo' = 'true'::jsonb
          AND r.data ->> '__demoBatchId' = ${batchId}) AS records
    `);
    return Number((result.rows[0] as { records?: number | string } | undefined)?.records ?? 0);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** `onboarding_state.demoRecords` lido com desconfiança: só uuids, só as tabelas conhecidas. */
function demoRecordsOf(value: unknown): DemoRecords {
  const source = typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
  const ids = (table: DemoTable) => (Array.isArray(source[table]) ? (source[table] as unknown[]) : [])
    .filter((id): id is string => typeof id === 'string' && UUID.test(id));
  return { sales_documents: ids('sales_documents'), crm_opportunities: ids('crm_opportunities'), catalog_items: ids('catalog_items'), parties: ids('parties') };
}

function uuidArray(ids: readonly string[]) {
  return sql`${`{${ids.filter((id) => UUID.test(id)).join(',')}}`}::uuid[]`;
}

/** Centavos inteiros → texto numeric(14,2), sem float. */
function centsToNumeric(cents: number): string {
  if (!Number.isSafeInteger(cents) || cents < 0) throw new Error('DEMO_DATA_CENTS_INVALID');
  return `${Math.trunc(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value : null);
const integer = (value: unknown, fallback: number): number => (typeof value === 'number' && Number.isSafeInteger(value) ? value : fallback);

/** Grava as fixtures de uma carga, na transação da carga, guardando os ids do lote. */
class DemoWriter {
  readonly records: DemoRecords = { sales_documents: [], crm_opportunities: [], catalog_items: [], parties: [] };
  private readonly partyIds = new Map<string, string>();
  private readonly items = new Map<string, { id: string; name: string }>();

  constructor(private readonly transaction: DatabaseTransaction, private readonly scope: DemoScope & { actorId: string }, private readonly batchId: string) {}

  async write(fixtures: readonly DemoFixture[]): Promise<number> {
    const of = (resource: DemoFixture['resource']) => fixtures.filter((fixture) => fixture.resource === resource);
    let created = 0;
    for (const fixture of of('parties')) created += await this.party(fixture);
    for (const fixture of of('catalog_items')) created += await this.item(fixture);
    created += await this.workspace(fixtures.filter((fixture) => (DEMO_WORKSPACE_RESOURCES as readonly string[]).includes(fixture.resource)));
    const opportunities = of('crm_opportunities');
    if (opportunities.length > 0) {
      const stages = await this.openStages();
      for (const [index, fixture] of opportunities.entries()) created += await this.opportunity(fixture, stages, index);
    }
    for (const fixture of of('sales_quotes')) created += await this.quote(fixture);
    return created;
  }

  private async party(fixture: DemoFixture): Promise<number> {
    const { tenantId, companyId, actorId } = this.scope;
    const id = randomUUID();
    const data = fixture.data;
    const roles = Array.isArray(data.roles) ? data.roles.filter((role): role is string => typeof role === 'string') : ['customer'];
    await this.transaction.execute(sql`
      INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, trade_name, email, notes, owner_id, is_demo, created_by, updated_by)
      VALUES (${id}::uuid, ${tenantId}, ${companyId}, ${text(data.kind) ?? 'pj'}, ${`{${roles.join(',')}}`}::text[], ${text(data.name) ?? 'Cliente Exemplo'},
        ${text(data.tradeName)}, ${text(data.email)}, ${text(data.notes)}, ${actorId}, true, ${actorId}, ${actorId})
    `);
    this.partyIds.set(String(data.ref), id);
    this.records.parties.push(id);
    return 1;
  }

  private async item(fixture: DemoFixture): Promise<number> {
    const { tenantId, companyId, actorId } = this.scope;
    const id = randomUUID();
    const data = fixture.data;
    const name = text(data.name) ?? 'Item Exemplo';
    // SKU com o começo do lote: nunca colide com um SKU real nem com o de um lote antigo.
    const sku = `${text(data.sku) ?? 'EXEMPLO'}-${this.batchId.replace(/[^0-9A-Za-z]/gu, '').slice(0, 8).toUpperCase()}`;
    await this.transaction.execute(sql`
      INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, unit, sale_price, description, owner_id, is_demo, created_by, updated_by)
      VALUES (${id}::uuid, ${tenantId}, ${companyId}, ${text(data.type) ?? 'produto'}, ${name}, ${sku}, ${text(data.unit) ?? 'UN'},
        ${centsToNumeric(integer(data.salePriceCents, 0))}::numeric, ${text(data.description)}, ${actorId}, true, ${actorId}, ${actorId})
    `);
    this.items.set(String(data.ref), { id, name });
    this.records.catalog_items.push(id);
    return 1;
  }

  private async workspace(fixtures: readonly DemoFixture[]): Promise<number> {
    if (fixtures.length === 0) return 0;
    const { tenantId, companyId, actorId } = this.scope;
    const inserted = await this.transaction.execute(sql`
      INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by, created_at, updated_at)
      SELECT gen_random_uuid(), ${tenantId}, ${companyId}, item ->> 'resource', item -> 'data', ${actorId}, ${actorId}, now(), now()
      FROM jsonb_array_elements(${JSON.stringify(fixtures)}::jsonb) AS item
      RETURNING id
    `);
    return inserted.rows.length;
  }

  /**
   * Etapas abertas do funil padrão, na ordem. Sem funil padrão ainda, cria o mesmo que o CrmService
   * criaria na primeira leitura (mesmos ids derivados, mesmo nome e etapas): a tela do Funil acha o funil pronto.
   */
  private async openStages(): Promise<Array<{ pipelineId: string; stageId: string }>> {
    const { tenantId, companyId } = this.scope;
    const existing = await this.transaction.execute(sql`
      SELECT id FROM public.crm_pipelines
      WHERE tenant_id = ${tenantId} AND company_id = ${companyId} AND is_default AND deleted_at IS NULL
      LIMIT 1
    `);
    let pipelineId = (existing.rows[0] as { id?: string } | undefined)?.id;
    if (!pipelineId) {
      const crmScope = { tenantId, companyId };
      pipelineId = crmIdempotentId(crmScope, CRM_SYSTEM_ACTOR, 'default-pipeline', 'v1');
      await this.transaction.execute(sql`
        INSERT INTO public.crm_pipelines (id, tenant_id, company_id, name, is_default, position, created_by, updated_by)
        VALUES (${pipelineId}::uuid, ${tenantId}, ${companyId}, ${CRM_DEFAULT_PIPELINE_NAME}, true, 0, ${CRM_SYSTEM_ACTOR}, ${CRM_SYSTEM_ACTOR})
        ON CONFLICT DO NOTHING
      `);
      for (const [position, stage] of CRM_DEFAULT_STAGES.entries()) {
        await this.transaction.execute(sql`
          INSERT INTO public.crm_stages (id, tenant_id, company_id, pipeline_id, name, position, probability_bp, kind, created_by, updated_by)
          VALUES (${crmIdempotentId(crmScope, CRM_SYSTEM_ACTOR, 'default-stage', String(position))}::uuid, ${tenantId}, ${companyId}, ${pipelineId}::uuid,
            ${stage.name}, ${position}, ${stage.probabilityBp}, ${stage.kind}, ${CRM_SYSTEM_ACTOR}, ${CRM_SYSTEM_ACTOR})
          ON CONFLICT DO NOTHING
        `);
      }
    }
    const stages = await this.transaction.execute(sql`
      SELECT id FROM public.crm_stages
      WHERE tenant_id = ${tenantId} AND company_id = ${companyId} AND pipeline_id = ${pipelineId}::uuid
        AND kind = 'aberta' AND deleted_at IS NULL
      ORDER BY position, id
    `);
    const rows = (stages.rows as Array<{ id: string }>).map((row) => ({ pipelineId: pipelineId!, stageId: row.id }));
    if (rows.length === 0) throw new Error('DEMO_DATA_CRM_STAGE_MISSING');
    return rows;
  }

  private async opportunity(fixture: DemoFixture, stages: Array<{ pipelineId: string; stageId: string }>, index: number): Promise<number> {
    const { tenantId, companyId, actorId } = this.scope;
    const data = fixture.data;
    const stage = stages[Math.min(integer(data.stagePosition, 0), stages.length - 1)]!;
    const partyId = this.partyIds.get(String(data.partyRef)) ?? null;
    const id = randomUUID();
    await this.transaction.execute(sql`
      INSERT INTO public.crm_opportunities (id, tenant_id, company_id, pipeline_id, stage_id, party_id, title, value, owner_id, position, notes, is_demo, created_by, updated_by)
      VALUES (${id}::uuid, ${tenantId}, ${companyId}, ${stage.pipelineId}::uuid, ${stage.stageId}::uuid, ${partyId}::uuid, ${text(data.title) ?? 'Oportunidade exemplo'},
        ${centsToNumeric(integer(data.valueCents, 0))}::numeric, ${actorId}, ${index}, ${text(data.notes)}, true, ${actorId}, ${actorId})
    `);
    await this.transaction.execute(sql`
      INSERT INTO public.crm_stage_history (tenant_id, company_id, opportunity_id, to_stage_id, to_status, created_by)
      VALUES (${tenantId}, ${companyId}, ${id}::uuid, ${stage.stageId}::uuid, 'aberta', ${actorId})
    `);
    this.records.crm_opportunities.push(id);
    return 1;
  }

  /** Orçamento (nunca venda): número da sequência de orçamentos, linhas que fecham ao centavo, sem parcelas. */
  private async quote(fixture: DemoFixture): Promise<number> {
    const { tenantId, companyId, actorId } = this.scope;
    const data = fixture.data;
    const partyId = this.partyIds.get(String(data.partyRef));
    const lines = (Array.isArray(data.lines) ? data.lines as DemoQuoteLine[] : [])
      .map((line) => ({ item: this.items.get(String(line.itemRef)), quantity: integer(line.quantity, 0), unitPriceCents: integer(line.unitPriceCents, -1) }))
      .filter((line): line is { item: { id: string; name: string }; quantity: number; unitPriceCents: number } => line.item !== undefined && line.quantity > 0 && line.unitPriceCents >= 0);
    if (!partyId || lines.length === 0) throw new Error('DEMO_DATA_QUOTE_REFERENCE_MISSING');
    const totalCents = lines.reduce((sum, line) => sum + line.quantity * line.unitPriceCents, 0);
    const status = data.status === 'enviado' ? 'enviado' : 'rascunho';
    const validDays = Math.min(Math.max(integer(data.validDays, 15), 1), 365);
    const claimed = await this.transaction.execute(sql`
      INSERT INTO public.document_sequences AS seq (tenant_id, company_id, kind, next_value)
      VALUES (${tenantId}, ${companyId}, 'orcamento', 2)
      ON CONFLICT (tenant_id, company_id, kind)
      DO UPDATE SET next_value = seq.next_value + 1, updated_at = pg_catalog.now()
      RETURNING (seq.next_value - 1)::text AS issued
    `);
    const number = Number((claimed.rows[0] as { issued?: string } | undefined)?.issued);
    if (!Number.isSafeInteger(number) || number < 1) throw new Error('DEMO_DATA_SEQUENCE_INVALID');
    const id = randomUUID();
    await this.transaction.execute(sql`
      INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, valid_until,
        items_total, total, notes, origin, owner_id, is_demo, created_by, updated_by)
      VALUES (${id}::uuid, ${tenantId}, ${companyId}, 'orcamento', ${number}, ${status}, ${partyId}::uuid,
        (now() AT TIME ZONE ${companyTimeZoneSql({ tenantId, companyId })})::date, (now() AT TIME ZONE ${companyTimeZoneSql({ tenantId, companyId })})::date + ${validDays}::int,
        ${centsToNumeric(totalCents)}::numeric, ${centsToNumeric(totalCents)}::numeric, ${text(data.notes)}, 'manual', ${actorId}, true, ${actorId}, ${actorId})
    `);
    for (const [index, line] of lines.entries()) {
      await this.transaction.execute(sql`
        INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, position, item_id, description, quantity, unit_price, line_total, created_by, updated_by)
        VALUES (${tenantId}, ${companyId}, ${id}::uuid, ${index + 1}, ${line.item.id}::uuid, ${line.item.name}, ${line.quantity}::numeric,
          ${centsToNumeric(line.unitPriceCents)}::numeric, ${centsToNumeric(line.quantity * line.unitPriceCents)}::numeric, ${actorId}, ${actorId})
      `);
    }
    this.records.sales_documents.push(id);
    return 1;
  }
}
