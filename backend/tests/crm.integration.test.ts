import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { CrmApiError, CrmService, drizzleCrmStore, postgresCrmLookups, salesQuoteGateway } from '../api/src/crm/index.js';
import { DatabaseService } from '../api/src/database/index.js';
import { NoopInventoryPort } from '../api/src/sales/noop-inventory.port.js';
import { SalesService, postgresSalesLookups, postgresSalesStore } from '../api/src/sales/sales.service.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { RecordingCommissionsPort, RecordingReceivablesPort } from './helpers/sales-test-ports.js';

import type { CrmContext } from '../api/src/crm/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { SalesContext } from '../api/src/sales/sales.service.js';

/*
 * F2-C7 no Postgres real (migração 20261202001300_f2_funil.sql), banco descartável dz23_f2_c7,
 * como dz23_app:
 *   - privilégio mínimo (lê, insere, UPDATE por coluna; sem DELETE/TRUNCATE; histórico só-inserção);
 *   - empresa B não lê nem grava oportunidade da A (RLS) nem aponta etapa ou pessoa da A (FK composta);
 *   - etapa de outro funil recusada (FK (pipeline_id, stage_id)); perdida sem motivo recusada (CHECK);
 *   - sales_documents.opportunity_id agora tem FK composta;
 *   - busca: search_text com título, contato e nome da pessoa sem acento;
 *   - serviço (Drizzle): funil padrão uma vez com 5 leituras simultâneas; mover grava histórico;
 *     etapa com oportunidade 409; orçamento pelo SalesService real, 10 pedidos simultâneos → 1
 *     orçamento; converter em venda marca a oportunidade como ganha.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-c7-${randomUUID()}`;
const companyA = `empresa-a-${randomUUID()}`;
const companyB = `empresa-b-${randomUUID()}`;
const scopeA = { tenantId, companyId: companyA };
const PARTY_A = randomUUID();
const PARTY_B = randomUUID();
const ITEM_A = randomUUID();
const SELLER_A = randomUUID();
const actor = 'user-c7-dono';
const TABLES = ['crm_pipelines', 'crm_stages', 'crm_opportunities', 'crm_stage_history'] as const;

type PgError = { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };

describeWithDatabase('F2-C7: funil no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let service: CrmService<DatabaseTransaction>;
  let sales: SalesService<DatabaseTransaction>;
  const audited: string[] = [];

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_POOL_MAX: '12',
      DATABASE_CONNECTION_TIMEOUT: '10000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    const salesStore = postgresSalesStore(database);
    sales = new SalesService<DatabaseTransaction>({
      store: salesStore,
      lookups: postgresSalesLookups(database),
      receivables: new RecordingReceivablesPort(scopeA),
      commissions: new RecordingCommissionsPort(),
      inventory: new NoopInventoryPort(),
      today: () => '2026-12-02',
    });
    service = new CrmService<DatabaseTransaction>({
      store: drizzleCrmStore(database),
      lookups: postgresCrmLookups(database),
      quotes: salesQuoteGateway(sales as SalesService<unknown>, salesStore.repository),
    });
    for (const [company, party, name] of [[companyA, PARTY_A, 'Padaria São João'], [companyB, PARTY_B, 'Outra']] as const) {
      await admin.query(
        `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
         VALUES ($1, $2, $3, 'pj', ARRAY['customer'], $4, 'dono', 'dono', 'dono')`, [party, tenantId, company, name],
      );
    }
    await admin.query(
      `INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'servico', 'Consultoria', $4, 100.00, 'dono')`,
      [ITEM_A, tenantId, companyA, `SKU-C7-${randomUUID()}`],
    );
    await admin.query(`INSERT INTO public.salespeople (id, tenant_id, company_id, name, user_id, created_by) VALUES ($1, $2, $3, 'Lucas', 'user-lucas', 'teste:fixture')`, [SELLER_A, tenantId, companyA]);
  });

  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  // Sem limpeza de propósito: o inquilino é aleatório por execução (nada colide) e apagar exigiria
  // desligar gatilhos das tabelas de vendas (ALTER TABLE), o que trava em impasse com os outros
  // testes de integração que rodam em paralelo no mesmo banco (CI). As linhas ficam no banco descartável.

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }
  const pgCode = (error: PgError) => error.code ?? error.cause?.code;
  const pgConstraint = (error: PgError) => error.constraint ?? error.cause?.constraint;

  async function asApp<T>(companyId: string | null, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      if (companyId) {
        await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      }
      return await work();
    } finally {
      await app.query('ROLLBACK');
    }
  }

  const salesContext = (actorId = actor): SalesContext => ({
    scope: scopeA,
    actorId,
    canApprove: true,
    audit: async (event) => { audited.push(event.action); },
    authorize: () => undefined,
  });
  const context = (actorId = actor): CrmContext => ({
    scope: scopeA,
    actorId,
    audit: async (event) => { audited.push(event.action); },
    authorize: () => undefined,
    sales: salesContext(actorId),
  });

  it('o app roda como dz23_app: lê e insere, UPDATE só por coluna, sem DELETE nem TRUNCATE; RLS forçado', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    for (const nameOf of TABLES) {
      const { rows } = await admin.query(`
        SELECT has_table_privilege('dz23_app', $1, 'SELECT') AS can_select,
               has_table_privilege('dz23_app', $1, 'INSERT') AS can_insert,
               has_table_privilege('dz23_app', $1, 'DELETE') AS can_delete,
               has_table_privilege('dz23_app', $1, 'TRUNCATE,REFERENCES,TRIGGER') AS can_destroy,
               has_column_privilege('dz23_app', $1, 'company_id', 'UPDATE') AS can_move_company,
               has_column_privilege('dz23_app', $1, 'created_at', 'UPDATE') AS can_change_created,
               has_any_column_privilege('dz23_scheduler', $1, 'SELECT,INSERT,UPDATE') AS scheduler_any,
               (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = $1::regclass) AS forced
      `, [`public.${nameOf}`]);
      expect(rows[0], nameOf).toEqual({
        can_select: true, can_insert: true, can_delete: false, can_destroy: false,
        can_move_company: false, can_change_created: false, scheduler_any: false, forced: true,
      });
    }
    const history = await admin.query("SELECT has_any_column_privilege('dz23_app', 'public.crm_stage_history', 'UPDATE') AS can_update");
    expect(history.rows[0].can_update).toBe(false);

  });

  it('funil padrão: 5 leituras simultâneas criam um só, com as 5 etapas', async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () => service.listPipelines(context())));
    const ids = new Set(results.flatMap((list) => list.map((pipeline) => pipeline.id)));
    expect(ids.size).toBe(1);
    expect(results[0]![0]!.stages.map((stage) => [stage.name, stage.kind, stage.probabilityBp])).toEqual([
      ['Novo lead', 'aberta', 1000], ['Qualificado', 'aberta', 3000], ['Proposta', 'aberta', 6000],
      ['Fechado ganho', 'ganha', 10000], ['Perdido', 'perdida', 0],
    ]);
    const { rows } = await admin.query('SELECT pg_catalog.count(*)::int AS total FROM public.crm_pipelines WHERE tenant_id = $1 AND company_id = $2', [tenantId, companyA]);
    expect(rows[0].total).toBe(1);
  });

  it('mover grava histórico (só-inserção até para o dono); etapa com oportunidade não sai (409); busca sem acento acha pela pessoa', async () => {
    const [pipeline] = await service.listPipelines(context());
    const created = await service.createOpportunity(context(), { title: 'Pão de queijo em lote', partyId: PARTY_A, salespersonId: SELLER_A, valueCents: 123456 });
    expect(created.ownerId).toBe('user-lucas');
    expect(created.valueCents).toBe(123456);
    const moved = await service.moveOpportunity(context(), created.id, { stageId: pipeline!.stages[1]!.id, position: 0 });
    expect(moved.stageId).toBe(pipeline!.stages[1]!.id);
    const { history } = await service.getOpportunity(context(), created.id);
    expect(history.map((entry) => entry.toStageId)).toEqual([pipeline!.stages[0]!.id, pipeline!.stages[1]!.id]);
    // Histórico só-inserção de verdade: nem o dono (migrador) altera ou apaga a linha gravada.
    for (const statement of ['UPDATE public.crm_stage_history SET reason = reason WHERE opportunity_id = $1', 'DELETE FROM public.crm_stage_history WHERE opportunity_id = $1']) {
      await admin.query('BEGIN');
      try {
        const error = await errorOf(admin.query(statement, [created.id]));
        expect(pgCode(error), statement).not.toBe('NO_ERROR');
      } finally {
        await admin.query('ROLLBACK');
      }
    }
    const error = await service.deleteStage(context(), pipeline!.stages[1]!.id).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(CrmApiError);
    expect((error as CrmApiError).code).toBe('STAGE_NOT_EMPTY');
    const found = await service.listOpportunities(context(), { search: 'SAO JOAO' });
    expect(found.items.map((item) => item.id)).toContain(created.id);
    const { rows } = await admin.query('SELECT search_text FROM public.crm_opportunities WHERE id = $1', [created.id]);
    expect(rows[0].search_text).toContain('padaria sao joao');
  });

  it('empresa B não lê nem grava oportunidade da A; FK composta recusa etapa e pessoa da A', async () => {
    const [pipeline] = await service.listPipelines(context());
    const created = await service.createOpportunity(context(), { title: 'Só da A' });
    const seen = await asApp(companyB, () => app.query('SELECT id FROM public.crm_opportunities WHERE id = $1', [created.id]));
    expect(seen.rowCount).toBe(0);
    const writeAsA = await asApp(companyB, () => errorOf(app.query(
      `INSERT INTO public.crm_opportunities (tenant_id, company_id, pipeline_id, stage_id, title, owner_id) VALUES ($1, $2, $3, $4, 'x', 'u')`,
      [tenantId, companyA, pipeline!.id, pipeline!.stages[0]!.id],
    )));
    expect(pgCode(writeAsA)).toBe('42501');
    const pointToA = await asApp(companyB, () => errorOf(app.query(
      `INSERT INTO public.crm_opportunities (tenant_id, company_id, pipeline_id, stage_id, title, owner_id) VALUES ($1, $2, $3, $4, 'x', 'u')`,
      [tenantId, companyB, pipeline!.id, pipeline!.stages[0]!.id],
    )));
    expect(pgCode(pointToA)).toBe('23503');
    const otherPipeline = await asApp(companyB, async () => {
      const pipelineB = randomUUID();
      const stageB = randomUUID();
      await app.query(`INSERT INTO public.crm_pipelines (id, tenant_id, company_id, name) VALUES ($1, $2, $3, 'Funil B')`, [pipelineB, tenantId, companyB]);
      await app.query(`INSERT INTO public.crm_stages (id, tenant_id, company_id, pipeline_id, name, kind) VALUES ($1, $2, $3, $4, 'Novo', 'aberta')`, [stageB, tenantId, companyB, pipelineB]);
      return errorOf(app.query(
        `INSERT INTO public.crm_opportunities (tenant_id, company_id, pipeline_id, stage_id, party_id, title, owner_id) VALUES ($1, $2, $3, $4, $5, 'x', 'u')`,
        [tenantId, companyB, pipelineB, stageB, PARTY_A],
      ));
    });
    expect(pgCode(otherPipeline)).toBe('23503');
    expect(pgConstraint(otherPipeline)).toBe('crm_opportunities_party_fkey');
    const updated = await asApp(companyB, () => app.query("UPDATE public.crm_opportunities SET title = 'roubado' WHERE id = $1", [created.id]));
    expect(updated.rowCount).toBe(0);
  });

  it('etapa de outro funil e perdida sem motivo: o banco recusa', async () => {
    const other = await service.createPipeline(context(), { name: `Outro ${randomUUID().slice(0, 8)}` });
    const [standard] = await service.listPipelines(context());
    const wrongStage = await asApp(companyA, () => errorOf(app.query(
      `INSERT INTO public.crm_opportunities (tenant_id, company_id, pipeline_id, stage_id, title, owner_id) VALUES ($1, $2, $3, $4, 'x', 'u')`,
      [tenantId, companyA, standard!.id, other.stages[0]!.id],
    )));
    expect(pgCode(wrongStage)).toBe('23503');
    expect(pgConstraint(wrongStage)).toBe('crm_opportunities_stage_fkey');
    const noReason = await asApp(companyA, () => errorOf(app.query(
      `INSERT INTO public.crm_opportunities (tenant_id, company_id, pipeline_id, stage_id, title, owner_id, status) VALUES ($1, $2, $3, $4, 'x', 'u', 'perdida')`,
      [tenantId, companyA, standard!.id, standard!.stages[4]!.id],
    )));
    expect(pgCode(noReason)).toBe('23514');
    const deleted = await asApp(companyA, () => errorOf(app.query('DELETE FROM public.crm_opportunities WHERE tenant_id = $1', [tenantId])));
    expect(pgCode(deleted)).toBe('42501');
  });

  it('sales_documents.opportunity_id: FK composta recusa oportunidade inexistente', async () => {
    const error = await asApp(companyA, () => errorOf(app.query(
      `INSERT INTO public.sales_documents (tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, owner_id, opportunity_id)
       VALUES ($1, $2, 'orcamento', 999001, 'rascunho', $3, '2026-12-02', 0, 0, 'u', $4)`,
      [tenantId, companyA, PARTY_A, randomUUID()],
    )));
    expect(pgCode(error)).toBe('23503');
    expect(pgConstraint(error)).toBe('sales_documents_opportunity_fkey');
  });

  it('orçamento pelo SalesService real: 10 pedidos simultâneos → 1 orçamento vinculado; converter marca ganha', async () => {
    const [pipeline] = await service.listPipelines(context());
    const created = await service.createOpportunity(context(), { title: 'Projeto grande', partyId: PARTY_A });
    const results = await Promise.all(Array.from({ length: 10 }, (_, index) => service.createQuote(context(), created.id, {
      idempotencyKey: `chave-c7-int-${String(index).padStart(4, '0')}`,
      items: [{ itemId: ITEM_A, quantity: '2' }],
    })));
    const quoteIds = new Set(results.map((result) => result.quote.id));
    expect(quoteIds.size).toBe(1);
    const quoteId = [...quoteIds][0]!;
    const { rows } = await admin.query("SELECT id, origin, opportunity_id FROM public.sales_documents WHERE tenant_id = $1 AND kind = 'orcamento' AND opportunity_id = $2", [tenantId, created.id]);
    expect(rows).toEqual([{ id: quoteId, origin: 'funil', opportunity_id: created.id }]);
    const linked = (await service.getOpportunity(context(), created.id)).opportunity;
    expect(linked.quoteId).toBe(quoteId);
    expect(linked.stageId).toBe(pipeline!.stages.find((stage) => stage.name === 'Proposta')!.id);

    await sales.convert(salesContext(), quoteId, { to: 'venda', idempotencyKey: 'chave-c7-convert-01' });
    const after = await service.getOpportunity(context(), created.id);
    expect(after.opportunity.status).toBe('ganha');
    expect(after.opportunity.stageId).toBe(pipeline!.stages.find((stage) => stage.kind === 'ganha')!.id);
    expect(audited.filter((action) => action === 'crm.opportunity.win')).toHaveLength(1);
  });
});
