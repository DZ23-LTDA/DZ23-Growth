import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { OperationalIntelligenceService, operationalVisibilityFor } from '../api/src/operational-intelligence/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';

/*
 * F2-H6 no Postgres real (banco descartável dz23_f2_h6), o serviço rodando como dz23_app com RLS:
 *   - os eventos de workspace saem com o dono e a direção do REGISTRO (o retrato do gatilho
 *     record_workspace_activity não guarda nenhum dos dois);
 *   - vendedor "só os seus" vê a própria venda (sales_document_events), a própria oportunidade
 *     (crm_stage_history) e o próprio negócio antigo; nada de colega, nada da oportunidade apagada;
 *   - perfil só "a receber" vê o título a receber e não o a pagar (F3-C4: dono e direção do título vêm da
 *     PARCELA do razão de mesmo id — a cópia da C3 —, nunca do JSON antigo, que aqui diz o contrário);
 *   - filtrar pela venda do colega não devolve nada; a venda da empresa B (mesmo vendedor) nunca
 *     aparece na linha do tempo da A.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

// UUID como em produção: sofia_conversation_log.tenant_id/company_id são uuid no banco.
const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const scopeA = { tenantId, companyId: companyA };
const seller = 'user-h6-vendedor';
const colleague = 'user-h6-colega';
const owner = 'user-h6-dono';

const PARTY_A = randomUUID();
const PARTY_B = randomUUID();
const SALE_MINE = randomUUID();
const SALE_THEIRS = randomUUID();
const SALE_B = randomUUID();
const PIPELINE = randomUUID();
const STAGE = randomUUID();
const OPP_MINE = randomUUID();
const OPP_THEIRS = randomUUID();
const OPP_DELETED = randomUUID();
const DEAL_MINE = randomUUID();
const DEAL_THEIRS = randomUUID();
const TITLE_RECEIVABLE = randomUUID();
const TITLE_PAYABLE = randomUUID();

function presetAccess(key: PresetProfileKey): EffectiveAccess {
  const preset = PRESET_PROFILES[key];
  return {
    profileId: `preset:${key}`, profileName: preset.name, isOwner: preset.isOwner,
    grants: preset.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

const receivablesOnly: EffectiveAccess = {
  profileId: 'p', profileName: 'Só a receber', isOwner: false, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  grants: [{ resource: 'finance_receivables', actions: ['view'], ownOnly: false }],
};

describeWithDatabase('F2-H6: linha do tempo "só os seus" e direção do financeiro no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let service: OperationalIntelligenceService;

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_POOL_MAX: '4',
      DATABASE_CONNECTION_TIMEOUT: '10000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    service = new OperationalIntelligenceService(database);

    for (const [company, party] of [[companyA, PARTY_A], [companyB, PARTY_B]] as const) {
      await admin.query(
        `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
         VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Cliente H6', $4, $4, $4)`, [party, tenantId, company, owner],
      );
    }
    const sales: Array<[string, string, string, string, number]> = [
      [SALE_MINE, companyA, PARTY_A, seller, 910001],
      [SALE_THEIRS, companyA, PARTY_A, colleague, 910002],
      [SALE_B, companyB, PARTY_B, seller, 910003],
    ];
    const items = new Map<string, string>();
    for (const company of [companyA, companyB]) {
      const item = randomUUID();
      items.set(company, item);
      await admin.query(
        `INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'servico', 'Consultoria H6', $4, 10.00, $5)`,
        [item, tenantId, company, `SKU-H6-${randomUUID()}`, owner],
      );
    }
    for (const [id, company, party, ownerId, number] of sales) {
      // Orçamento em rascunho com uma linha (a conferência adiada exige linha e totais batendo).
      await admin.query('BEGIN');
      await admin.query(
        `INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, owner_id, created_by, updated_by)
         VALUES ($1, $2, $3, 'orcamento', $4, 'rascunho', $5, '2026-12-02', 10.00, 10.00, $6, $6, $6)`, [id, tenantId, company, number, party, ownerId],
      );
      await admin.query(
        `INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, position, item_id, description, quantity, unit_price, line_total)
         VALUES ($1, $2, $3, 1, $4, 'Consultoria H6', 1, 10.00, 10.00)`, [tenantId, company, id, items.get(company)],
      );
      await admin.query('COMMIT');
      await admin.query(
        `INSERT INTO public.sales_document_events (tenant_id, company_id, document_id, to_status, created_by) VALUES ($1, $2, $3, 'rascunho', $4)`,
        [tenantId, company, id, ownerId],
      );
    }
    await admin.query(`INSERT INTO public.crm_pipelines (id, tenant_id, company_id, name) VALUES ($1, $2, $3, 'Funil H6')`, [PIPELINE, tenantId, companyA]);
    await admin.query(`INSERT INTO public.crm_stages (id, tenant_id, company_id, pipeline_id, name, kind) VALUES ($1, $2, $3, $4, 'Novo', 'aberta')`, [STAGE, tenantId, companyA, PIPELINE]);
    for (const [id, ownerId, title, deleted] of [
      [OPP_MINE, seller, 'Minha oportunidade H6', false], [OPP_THEIRS, colleague, 'Oportunidade do colega H6', false], [OPP_DELETED, seller, 'Oportunidade apagada H6', true],
    ] as const) {
      await admin.query(
        `INSERT INTO public.crm_opportunities (id, tenant_id, company_id, pipeline_id, stage_id, title, owner_id, created_by, updated_by, deleted_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $7, CASE WHEN $8::boolean THEN now() ELSE NULL END)`,
        [id, tenantId, companyA, PIPELINE, STAGE, title, ownerId, deleted],
      );
      await admin.query(
        `INSERT INTO public.crm_stage_history (tenant_id, company_id, opportunity_id, to_stage_id, to_status, created_by) VALUES ($1, $2, $3, $4, 'aberta', $5)`,
        [tenantId, companyA, id, STAGE, ownerId],
      );
    }
    // O gatilho record_workspace_activity grava o evento com um retrato SEM ownerId e SEM direction.
    for (const [id, resource, data, author] of [
      [DEAL_MINE, 'deals', { title: 'Meu negócio H6', status: 'aberto', ownerId: seller }, seller],
      [DEAL_THEIRS, 'deals', { title: 'Negócio do colega H6', status: 'aberto', ownerId: colleague }, colleague],
      // F3-C4: o JSON antigo diz o CONTRÁRIO do razão (direção e dono): a linha do tempo segue o razão.
      [TITLE_RECEIVABLE, 'finance', { title: 'Parcela H6', direction: 'pagar', ownerId: colleague, amountCents: 10000 }, owner],
      [TITLE_PAYABLE, 'finance', { title: 'Aluguel H6', direction: 'receber', ownerId: seller, amountCents: 20000 }, owner],
    ] as const) {
      await admin.query(
        `INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $6)`,
        [id, tenantId, companyA, resource, JSON.stringify(data), author],
      );
    }
    // F3-C4: a cópia dos títulos no razão como a C3 faz (documento + parcela com o MESMO id do registro antigo).
    // (Este inquilino de teste não tem linha em companies: a categoria é gravada pelo migrador, sem os padrões.)
    for (const [installment, direction, ownerId, kind, cents] of [
      [TITLE_RECEIVABLE, 'receber', seller, 'receita', 10_000], [TITLE_PAYABLE, 'pagar', owner, 'despesa', 20_000],
    ] as const) {
      const document = randomUUID();
      const category = randomUUID();
      await admin.query('BEGIN');
      try {
        await admin.query(`INSERT INTO public.fin_categories (id, tenant_id, company_id, name, kind, dre_group, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [category, tenantId, companyA, `Categoria H6 ${kind}`, kind, kind === 'receita' ? 'receita_bruta' : 'despesas_operacionais', owner]);
        await admin.query(`INSERT INTO public.fin_documents (id, tenant_id, company_id, direction, description, competence_date, origin, total_cents, installments_count, owner_id, legacy_source, created_by)
          VALUES ($1, $2, $3, $4, 'Título H6', '2026-12-01', 'migracao', $5, 1, $6, 'workspace', $6)`, [document, tenantId, companyA, direction, cents, ownerId]);
        await admin.query(`INSERT INTO public.fin_allocations (tenant_id, company_id, document_id, line, category_id, amount_cents, created_by) VALUES ($1, $2, $3, 1, $4, $5, $6)`,
          [tenantId, companyA, document, category, cents, owner]);
        await admin.query(`INSERT INTO public.fin_installments (id, tenant_id, company_id, document_id, number, due_date, amount_cents, owner_id, legacy_source, created_by)
          VALUES ($1, $2, $3, $4, 1, '2026-12-10', $5, $6, 'workspace', $6)`, [installment, tenantId, companyA, document, cents, ownerId]);
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK');
        throw error;
      }
    }
  });

  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  // Sem limpeza de propósito (como C2/C7): inquilino aleatório por execução; histórico do funil é só-inserção.

  it('o retrato gravado pelo gatilho não tem dono nem direção (é por isso que o serviço lê o registro)', async () => {
    const { rows } = await admin.query(
      `SELECT snapshot FROM public.workspace_activity_events WHERE tenant_id = $1 AND company_id = $2 AND record_id = ANY($3::uuid[])`,
      [tenantId, companyA, [DEAL_MINE, TITLE_RECEIVABLE]],
    );
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.snapshot).not.toHaveProperty('ownerId');
      expect(row.snapshot).not.toHaveProperty('direction');
    }
  });

  it('vendedor "só os seus": a própria venda e oportunidade, com ownerId; nada de colega, apagado nem negócio antigo', async () => {
    const events = await service.timeline(scopeA, 100, {}, operationalVisibilityFor(seller, presetAccess('vendedor')));
    // F2-I2: o negócio antigo (workspace_records deals) saiu da linha do tempo, mesmo o próprio.
    // F3-A1: o vendedor vê contas a receber "só as suas" — o título a receber dele aparece; o a pagar não.
    expect(events.map((event) => event.recordId).sort()).toEqual([OPP_MINE, SALE_MINE, TITLE_RECEIVABLE].sort());
    for (const event of events) expect(event.ownerId).toBe(seller);
    expect(JSON.stringify(events)).not.toMatch(/colega|apagada|Aluguel/u);
  });

  it('perfil só "a receber": o título a receber com direction; o a pagar não aparece', async () => {
    const events = await service.timeline(scopeA, 100, {}, operationalVisibilityFor('user-h6-financeiro', receivablesOnly));
    expect(events.map((event) => [event.recordId, event.direction, event.ownerId])).toEqual([[TITLE_RECEIVABLE, 'receber', seller]]);
  });

  it('filtro pela venda do colega: nada para o vendedor; o dono vê só os eventos dela', async () => {
    const asSeller = await service.timeline(scopeA, 100, { resource: 'sales', recordId: SALE_THEIRS }, operationalVisibilityFor(seller, presetAccess('vendedor')));
    expect(asSeller).toEqual([]);
    const asOwner = await service.timeline(scopeA, 100, { resource: 'sales', recordId: SALE_THEIRS }, operationalVisibilityFor(owner, presetAccess('dono')));
    expect(asOwner.map((event) => [event.resource, event.recordId, event.ownerId, event.title])).toEqual([
      ['sales', SALE_THEIRS, colleague, 'Orçamento nº 910002'],
    ]);
  });

  it('dono da empresa A: tudo da A com dono e direção; nada da B (mesmo vendedor) nem da oportunidade apagada', async () => {
    const events = await service.timeline(scopeA, 100, {}, operationalVisibilityFor(owner, presetAccess('dono')));
    expect(events.map((event) => event.recordId).sort()).toEqual(
      [SALE_MINE, SALE_THEIRS, OPP_MINE, OPP_THEIRS, TITLE_RECEIVABLE, TITLE_PAYABLE].sort(),
    );
    // F2-I2: eventos dos negócios antigos não entram (nem para o dono).
    expect(events.map((event) => event.recordId)).not.toEqual(expect.arrayContaining([DEAL_MINE]));
    expect(events.map((event) => event.recordId)).not.toEqual(expect.arrayContaining([DEAL_THEIRS]));
    expect(events.map((event) => event.recordId)).not.toContain(SALE_B);
    const finance = Object.fromEntries(events.filter((event) => event.resource === 'finance').map((event) => [event.recordId, event.direction]));
    expect(finance).toEqual({ [TITLE_RECEIVABLE]: 'receber', [TITLE_PAYABLE]: 'pagar' });
  });
});
