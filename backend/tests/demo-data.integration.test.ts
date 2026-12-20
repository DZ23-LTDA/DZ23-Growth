import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { DrizzleAuditTrailRepository } from '../api/src/audit-trail/audit-trail.repository.js';
import { AuditTrailService } from '../api/src/audit-trail/audit-trail.service.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresDemoDataRepository } from '../api/src/onboarding-missions/demo-data.repository.js';
import { DemoAlreadyLoadedError, DemoDataService } from '../api/src/onboarding-missions/demo-data.service.js';
import { PostgresMissionsRepository } from '../api/src/onboarding-missions/missions.repository.js';
import { OnboardingMissionsService } from '../api/src/onboarding-missions/missions.service.js';
import { PostgresSearchRepository } from '../api/src/search/search.repository.js';
import { SearchService } from '../api/src/search/search.service.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DemoLoadResult, DemoRemoveResult, DemoWrittenHook } from '../api/src/onboarding-missions/demo-data.service.js';
import type { SearchAccessPort } from '../api/src/search/search.service.js';

/*
 * F1-F3 no Postgres real, com o papel da aplicação (dz23_app) e RLS; F2-I1 (banco dz23_f2_i1) no domínio novo:
 *   - carregar grava 18: 5 pessoas, 5 itens, 3 oportunidades e 2 orçamentos (is_demo = true, ids em
 *     onboarding_state.demoRecords) e 3 tarefas (data.__demo + lote; F5-L1: sem compromissos); nenhuma venda,
 *     nenhum título; carregar de novo é 409; duas cargas ao mesmo tempo viram uma;
 *   - as missões ignoram a demonstração; a busca devolve isDemo: true;
 *   - remover apaga (deleted_at) SÓ o lote atual: dado real, linha de demonstração de fora do lote,
 *     "__demo" em texto e registro real com o lote forjado ficam; lote da F1 (registros) também sai;
 *   - nada cruza empresas (mesmo inquilino): a carga da A não aparece na B, remover na B não toca na A;
 *   - demo.load e demo.remove vão para audit_trail na mesma transação; se a trilha falhar, nada fica.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const run = randomUUID().slice(0, 8);
const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const companyNoSettings = randomUUID();
const companyF1Batch = randomUUID();
const owner = `u-dono-${run}`;

function ownerAccess(): EffectiveAccess {
  const preset = PRESET_PROFILES.dono;
  return {
    profileId: 'perfil-dono', profileName: preset.name, isOwner: preset.isOwner,
    grants: preset.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

const searchAccess: SearchAccessPort = { effectiveFor: async () => ownerAccess() };

function fakeRequest(companyId: string): FastifyRequest {
  return {
    id: `req-${randomUUID()}`,
    ip: '127.0.0.1',
    authenticated: true,
    actor: { id: owner, role: 'manager', tenantId, companyId, companyIds: [companyId] },
    membershipContext: {
      actorId: owner, tenantId, companyId, tenantRole: 'manager', companyRole: 'company_owner',
      status: 'active', allowedCompanyIds: [companyId], roles: ['manager'],
    },
  } as unknown as FastifyRequest;
}

describeWithDatabase('dados de demonstração no banco real com RLS (F1-F3; F2-I1 no domínio novo)', () => {
  let fixtures: Pool;
  let database: DatabaseService;
  let demo: DemoDataService;
  let missions: OnboardingMissionsService;
  let search: SearchService;
  let audit: AuditTrailService;
  const realIds: Record<string, string> = {};

  const scope = (companyId: string) => ({ tenantId, companyId, actorId: owner });

  async function record(companyId: string, resource: string, data: Record<string, unknown>): Promise<string> {
    const id = randomUUID();
    await fixtures.query(
      `INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $6)`,
      [id, tenantId, companyId, resource, JSON.stringify(data), owner],
    );
    return id;
  }

  async function party(companyId: string, name: string, demo = false): Promise<string> {
    const id = randomUUID();
    await fixtures.query(
      `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, is_demo, created_by, updated_by)
       VALUES ($1, $2, $3, 'pj', ARRAY['customer'], $4, $5, $6, $5, $5)`,
      [id, tenantId, companyId, name, owner, demo],
    );
    return id;
  }

  async function activeRows(companyId: string) {
    const result = await fixtures.query<{ id: string; resource: string; data: Record<string, unknown> }>(
      `SELECT id::text, resource, data FROM public.workspace_records
       WHERE tenant_id = $1 AND company_id = $2 AND deleted_at IS NULL ORDER BY created_at, id`,
      [tenantId, companyId],
    );
    return result.rows;
  }

  /** Linhas vivas do domínio novo da empresa: tabela → { id, is_demo, extra }. */
  async function domainRows(companyId: string) {
    const rows = await fixtures.query<{ tbl: string; id: string; is_demo: boolean; extra: string | null }>(
      `SELECT 'parties' AS tbl, id::text, is_demo, roles::text AS extra FROM public.parties WHERE tenant_id = $1 AND company_id = $2 AND deleted_at IS NULL
       UNION ALL SELECT 'catalog_items', id::text, is_demo, type FROM public.catalog_items WHERE tenant_id = $1 AND company_id = $2 AND deleted_at IS NULL
       UNION ALL SELECT 'crm_opportunities', id::text, is_demo, status FROM public.crm_opportunities WHERE tenant_id = $1 AND company_id = $2 AND deleted_at IS NULL
       UNION ALL SELECT 'sales_documents', id::text, is_demo, kind || ':' || status FROM public.sales_documents WHERE tenant_id = $1 AND company_id = $2 AND deleted_at IS NULL`,
      [tenantId, companyId],
    );
    return rows.rows;
  }

  const countBy = (rows: Array<{ tbl: string; is_demo: boolean }>, demoOnly = true) => {
    const counts: Record<string, number> = {};
    for (const row of rows) if (!demoOnly || row.is_demo) counts[row.tbl] = (counts[row.tbl] ?? 0) + 1;
    return counts;
  };

  async function onboardingState(companyId: string): Promise<Record<string, unknown> | undefined> {
    const result = await fixtures.query<{ onboarding_state: Record<string, unknown> }>(
      'SELECT onboarding_state FROM public.company_settings WHERE tenant_id = $1 AND company_id = $2 AND deleted_at IS NULL',
      [tenantId, companyId],
    );
    return result.rows[0]?.onboarding_state;
  }

  async function auditActions(companyId: string) {
    const result = await fixtures.query<{ action: string; resource: string; record_id: string | null; summary: string; actor_id: string }>(
      'SELECT action, resource, record_id, summary, actor_id FROM public.audit_trail WHERE tenant_id = $1 AND company_id = $2 ORDER BY occurred_at, id',
      [tenantId, companyId],
    );
    return result.rows;
  }

  /** O mesmo que o plugin faz: grava o evento na transação do repositório. */
  function trail<TResult extends DemoLoadResult | DemoRemoveResult>(companyId: string, action: 'demo.load' | 'demo.remove'): DemoWrittenHook<TResult> {
    return async (result, transaction) => {
      if (!transaction) throw new Error('o repositório do Postgres deveria passar a transação');
      const count = 'created' in result ? result.created : result.removed;
      await audit.recordInTransaction(fakeRequest(companyId), {
        action, resource: 'onboarding', ...(result.batchId ? { recordId: result.batchId } : {}), summary: `${action}: ${count} registros`,
      }, transaction);
    };
  }

  beforeAll(async () => {
    fixtures = new Pool({ connectionString: migrationUrl, max: 3 });
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    demo = new DemoDataService({ repository: new PostgresDemoDataRepository(database) });
    missions = new OnboardingMissionsService({ repository: new PostgresMissionsRepository(database), phase: 'F2' });
    search = new SearchService({ repository: new PostgresSearchRepository(database), access: searchAccess });
    audit = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), ipSalt: 'sal-de-integracao-da-demonstracao-f3-32-caracteres', nodeEnv: 'test' });

    await fixtures.query('INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, $3, $4)', [tenantId, `f3-${run}`, 'Inquilino F3', 'active']);
    await fixtures.query(
      `INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES
         ($1, $5, $6, 'Empresa A F3', 'active'), ($2, $5, $7, 'Empresa B F3', 'active'), ($3, $5, $8, 'Empresa sem config F3', 'active'),
         ($4, $5, $9, 'Empresa lote F1', 'active')`,
      [companyA, companyB, companyNoSettings, companyF1Batch, tenantId, `f3-a-${run}`, `f3-b-${run}`, `f3-c-${run}`, `f3-d-${run}`],
    );
    for (const [companyId, branch] of [[companyA, 'comercio'], [companyB, 'servicos']] as const) {
      await fixtures.query(
        `INSERT INTO public.company_settings (id, tenant_id, company_id, business_branch, branch_confirmed_at, onboarding_state)
         VALUES ($1, $2, $3, $4, now(), $5::jsonb)`,
        [randomUUID(), tenantId, companyId, branch, JSON.stringify({ dismissedMissions: ['whatsapp'], outraChave: 1 })],
      );
      await fixtures.query(
        `INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'company_owner', 'active')`,
        [randomUUID(), tenantId, companyId, owner],
      );
    }
    // Dados reais criados ANTES da demonstração.
    realIds.party = await party(companyA, 'Cliente de verdade Joaquim');
    // Linha marcada como demonstração por fora do lote (outro lote, gravado à mão): não é do lote atual.
    realIds.strayDemoParty = await party(companyA, 'Cliente Exemplo de outro lote', true);
    realIds.oldBatch = await record(companyA, 'contacts', { name: 'Cliente Exemplo antigo', __demo: true, __demoBatchId: 'lote-antigo' });
    realIds.textFlag = await record(companyA, 'tasks', { title: 'Tarefa com marca em texto', __demo: 'true' });
    realIds.partyB = await party(companyB, 'Cliente de verdade da B');
  }, 60_000);

  afterAll(async () => {
    await database?.shutdown();
    await fixtures?.end();
  });

  it('carregar: 18 do ramo no domínio novo (pessoas, itens, oportunidades, 2 orçamentos) e nos registros (tarefas; F5-L1: sem compromissos)', async () => {
    const result = await demo.load(scope(companyA), trail(companyA, 'demo.load'));
    expect(result).toMatchObject({ created: 18, branch: 'comercio' });

    const workspace = (await activeRows(companyA)).filter((row) => row.data.__demoBatchId === result.batchId);
    expect(workspace.every((row) => row.data.__demo === true)).toBe(true);
    // F5-L1: a demonstração não grava mais compromisso no JSON antigo de agenda (o banco recusa).
    expect(Object.fromEntries(['tasks', 'calendar'].map((resource) => [resource, workspace.filter((row) => row.resource === resource).length])))
      .toEqual({ tasks: 3, calendar: 0 });
    // Nada nos recursos antigos (contacts, products, deals) nem em finance.
    expect(workspace.filter((row) => ['contacts', 'products', 'deals', 'finance'].includes(row.resource))).toEqual([]);

    const domain = (await domainRows(companyA)).filter((row) => row.is_demo && row.id !== realIds.strayDemoParty);
    expect(countBy(domain)).toEqual({ parties: 5, catalog_items: 5, crm_opportunities: 3, sales_documents: 2 });
    // Comércio: só produtos; só orçamentos (rascunho e enviado), nenhuma venda.
    expect(domain.filter((row) => row.tbl === 'catalog_items').every((row) => row.extra === 'produto')).toBe(true);
    expect(domain.filter((row) => row.tbl === 'sales_documents').map((row) => row.extra).sort()).toEqual(['orcamento:enviado', 'orcamento:rascunho']);
    // Nenhum título a receber, comissão ou vínculo de recebível.
    const money = await fixtures.query(
      `SELECT (SELECT count(*) FROM public.workspace_records WHERE tenant_id = $1 AND company_id = $2 AND resource = 'finance')::int AS finance,
              (SELECT count(*) FROM public.sales_receivable_links WHERE tenant_id = $1 AND company_id = $2)::int AS links`,
      [tenantId, companyA],
    );
    expect(money.rows[0]).toEqual({ finance: 0, links: 0 });

    const state = await onboardingState(companyA);
    expect(state).toMatchObject({ dismissedMissions: ['whatsapp'], outraChave: 1, demoBatchId: result.batchId });
    const records = state?.demoRecords as Record<string, string[]>;
    expect(Object.fromEntries(Object.entries(records).map(([key, value]) => [key, value.length])))
      .toEqual({ parties: 5, catalog_items: 5, crm_opportunities: 3, sales_documents: 2 });
    expect(await demo.status(scope(companyA))).toEqual({ loaded: true, records: 18 });

    const events = await auditActions(companyA);
    expect(events).toEqual([expect.objectContaining({ action: 'demo.load', resource: 'onboarding', record_id: result.batchId, actor_id: owner })]);
    // Item de demonstração não abriu estoque.
    const stock = await fixtures.query('SELECT count(*)::int AS total FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2', [tenantId, companyA]);
    expect(stock.rows[0]).toEqual({ total: 0 });
  });

  it('carregar de novo: 409 e nada duplicado', async () => {
    await expect(demo.load(scope(companyA), trail(companyA, 'demo.load'))).rejects.toBeInstanceOf(DemoAlreadyLoadedError);
    expect(countBy(await domainRows(companyA))).toEqual({ parties: 6, catalog_items: 5, crm_opportunities: 3, sales_documents: 2 });
    expect((await auditActions(companyA)).map((event) => event.action)).toEqual(['demo.load']);
  });

  it('as missões ignoram a demonstração: orçamento, produto e cliente de exemplo não concluem nada', async () => {
    const response = await missions.list({ tenantId, companyId: companyA, businessUnitIds: [] });
    const status = Object.fromEntries(response.missions.map((mission) => [mission.id, mission.status]));
    expect(status).toMatchObject({
      primeiro_cliente: 'feita', primeiro_produto: 'a_fazer', primeiro_orcamento: 'a_fazer', primeira_venda: 'a_fazer', primeira_venda_caixa: 'a_fazer',
    });
    expect(response).toMatchObject({ done: 1, total: 7 });
  });

  it('a busca devolve a demonstração sempre com isDemo: true (com o selo), e o real sem', async () => {
    const results = (await search.search({ tenantId, companyId: companyA, actorId: owner, query: 'Exemplo', businessUnitIds: [] })).results;
    const demoCustomers = results.filter((result) => result.type === 'customer' && /^Cliente Exemplo \d$/u.test(result.title));
    expect(demoCustomers.length).toBeGreaterThan(0);
    expect(demoCustomers.every((result) => result.isDemo === true)).toBe(true);
    const demoQuotes = (await search.search({ tenantId, companyId: companyA, actorId: owner, query: 'orçamento', types: ['sale'], businessUnitIds: [] })).results;
    expect(demoQuotes).toHaveLength(2);
    expect(demoQuotes.every((result) => result.isDemo === true && /^Orçamento nº \d+ · Cliente Exemplo \d$/u.test(result.title))).toBe(true);
    const real = (await search.search({ tenantId, companyId: companyA, actorId: owner, query: 'Joaquim', businessUnitIds: [] })).results
      .find((result) => result.id === realIds.party);
    expect(real).toBeDefined();
    expect(real).not.toHaveProperty('isDemo');
  });

  it('não vaza entre empresas: a B não vê a demonstração da A, remover na B não toca na A, e a B carrega a dela', async () => {
    expect(await demo.status(scope(companyB))).toEqual({ loaded: false, records: 0 });
    expect(countBy(await domainRows(companyB))).toEqual({});
    const searchB = await search.search({ tenantId, companyId: companyB, actorId: owner, query: 'Exemplo', businessUnitIds: [] });
    expect(searchB.results).toEqual([]);

    expect(await demo.remove(scope(companyB), trail(companyB, 'demo.remove'))).toEqual({ removed: 0 });
    expect(await demo.status(scope(companyA))).toEqual({ loaded: true, records: 18 });

    const loadedB = await demo.load(scope(companyB), trail(companyB, 'demo.load'));
    expect(loadedB).toMatchObject({ created: 18, branch: 'servicos' });
    expect((await domainRows(companyB)).filter((row) => row.tbl === 'catalog_items').every((row) => row.extra === 'servico')).toBe(true);
    // A trilha da B ficou na B.
    expect((await auditActions(companyB)).map((event) => event.action)).toEqual(['demo.load']);
    expect((await auditActions(companyA)).map((event) => event.action)).toEqual(['demo.load']);
  });

  it('remover apaga só o lote atual: dado real, linha de demonstração de fora do lote e registro antigo ficam', async () => {
    const state = await onboardingState(companyA);
    const batchId = String(state?.demoBatchId);
    // Registro real com o lote atual "forjado", mas sem __demo: não pode sair.
    realIds.forged = await record(companyA, 'tasks', { title: 'Tarefa real com lote copiado', __demoBatchId: batchId });
    // Outro recurso com a marca e o lote atual (não é recurso de demonstração): fica.
    realIds.otherResource = await record(companyA, 'finance', { description: 'Lançamento real', __demo: true, __demoBatchId: batchId });
    // Orçamento real criado depois da carga, para um cliente e um item de demonstração. F2-FIX16 (I-4): o
    // cliente e o item FICAM (em uso por registro real; a resposta conta em `kept`) e o orçamento real fica.
    const demoParty = (state?.demoRecords as Record<string, string[]>).parties[0]!;
    const demoItem = (state?.demoRecords as Record<string, string[]>).catalog_items[0]!;
    realIds.realQuote = randomUUID();
    const client = await fixtures.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, owner_id, created_by, updated_by)
         VALUES ($1, $2, $3, 'orcamento', 900, 'rascunho', $4, '2026-12-02', 10.00, 10.00, $5, $5, $5)`,
        [realIds.realQuote, tenantId, companyA, demoParty, owner],
      );
      await client.query(
        `INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, position, item_id, description, quantity, unit_price, line_total)
         VALUES ($1, $2, $3, 1, $4, 'Item', 1, 10.00, 10.00)`,
        [tenantId, companyA, realIds.realQuote, demoItem],
      );
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    expect(await demo.remove(scope(companyA), trail(companyA, 'demo.remove'))).toEqual({ removed: 16, kept: 2 }); // F5-L1: 18 do lote (sem compromissos) − 2 em uso pelo orçamento real

    const remaining = await activeRows(companyA);
    expect(remaining.map((row) => row.id).sort()).toEqual([realIds.oldBatch, realIds.textFlag, realIds.forged, realIds.otherResource].sort());
    const domain = await domainRows(companyA);
    expect(domain.map((row) => row.id).sort()).toEqual([realIds.party, realIds.strayDemoParty, realIds.realQuote, demoParty, demoItem].sort());
    expect(await onboardingState(companyA)).toEqual({ dismissedMissions: ['whatsapp'], outraChave: 1 });
    expect(await demo.status(scope(companyA))).toEqual({ loaded: false, records: 0 });
    // Remoção lógica: as linhas continuam, com deleted_at.
    const deleted = await fixtures.query(
      `SELECT (SELECT count(*) FROM public.parties WHERE tenant_id = $1 AND company_id = $2 AND deleted_at IS NOT NULL AND is_demo)::int AS parties,
              (SELECT count(*) FROM public.sales_documents WHERE tenant_id = $1 AND company_id = $2 AND deleted_at IS NOT NULL AND is_demo)::int AS quotes`,
      [tenantId, companyA],
    );
    expect(deleted.rows[0]).toEqual({ parties: 4, quotes: 2 });
    // A da B segue inteira, e o cliente real da B também.
    expect(await demo.status(scope(companyB))).toEqual({ loaded: true, records: 18 });
    expect((await domainRows(companyB)).map((row) => row.id)).toContain(realIds.partyB);

    const events = await auditActions(companyA);
    expect(events.map((event) => event.action)).toEqual(['demo.load', 'demo.remove']);
    expect(events[1]).toMatchObject({ resource: 'onboarding', record_id: batchId, actor_id: owner });

    // Remover de novo: 0, sem novo evento.
    expect(await demo.remove(scope(companyA), trail(companyA, 'demo.remove'))).toEqual({ removed: 0 });
    expect((await auditActions(companyA)).map((event) => event.action)).toEqual(['demo.load', 'demo.remove']);
  });

  it('lote carregado antes da F2 (contatos, produtos e oportunidades nos registros) sai inteiro ao remover', async () => {
    await fixtures.query(
      `INSERT INTO public.company_settings (id, tenant_id, company_id, onboarding_state) VALUES ($1, $2, $3, $4::jsonb)`,
      [randomUUID(), tenantId, companyF1Batch, JSON.stringify({ demoBatchId: 'lote-f1' })],
    );
    for (const resource of ['contacts', 'products', 'deals', 'tasks', 'calendar']) {
      await record(companyF1Batch, resource, { name: `Exemplo ${resource}`, title: `Exemplo ${resource}`, __demo: true, __demoBatchId: 'lote-f1' });
    }
    const keep = await record(companyF1Batch, 'contacts', { name: 'Contato real' });
    expect(await demo.status(scope(companyF1Batch))).toEqual({ loaded: true, records: 5 });
    expect(await demo.remove(scope(companyF1Batch))).toEqual({ removed: 5 });
    expect((await activeRows(companyF1Batch)).map((row) => row.id)).toEqual([keep]);
  });

  it('se a trilha falhar, a carga é desfeita (nada de demonstração sem registro na auditoria; numeração volta)', async () => {
    const before = await fixtures.query('SELECT next_value::int AS next FROM public.document_sequences WHERE tenant_id = $1 AND company_id = $2 AND kind = $3', [tenantId, companyA, 'orcamento']);
    const failing: DemoWrittenHook<DemoLoadResult> = async () => { throw new Error('trilha fora do ar (simulado)'); };
    await expect(demo.load(scope(companyA), failing)).rejects.toThrow(/trilha fora do ar/u);
    expect(await demo.status(scope(companyA))).toEqual({ loaded: false, records: 0 });
    expect((await onboardingState(companyA))?.demoBatchId).toBeUndefined();
    // A linha de fora do lote e (F2-FIX16) o cliente e o item de demonstração que ficaram por estarem em uso.
    expect(countBy(await domainRows(companyA))).toEqual({ parties: 2, catalog_items: 1 });
    const after = await fixtures.query('SELECT next_value::int AS next FROM public.document_sequences WHERE tenant_id = $1 AND company_id = $2 AND kind = $3', [tenantId, companyA, 'orcamento']);
    expect(after.rows).toEqual(before.rows);
  });

  it('duas cargas ao mesmo tempo: uma grava 18, a outra é 409 (a segunda começa com a primeira ainda aberta)', async () => {
    // Outra conexão (outro pool), para a segunda carga correr de verdade em paralelo.
    const otherDatabase = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    const otherDemo = new DemoDataService({ repository: new PostgresDemoDataRepository(otherDatabase) });
    let second: Promise<DemoLoadResult> | undefined;
    try {
      const first = demo.load(scope(companyA), async (result, transaction) => {
        // Primeira carga já gravou, mas ainda não confirmou: a segunda começa agora.
        second = otherDemo.load(scope(companyA));
        second.catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 400));
        await trail<DemoLoadResult>(companyA, 'demo.load')(result, transaction);
      });
      const results = await Promise.allSettled([first]);
      const secondResult = await Promise.allSettled([second!]);
      expect(results[0]!.status).toBe('fulfilled');
      expect(secondResult[0]!.status).toBe('rejected');
      expect((secondResult[0] as PromiseRejectedResult).reason).toBeInstanceOf(DemoAlreadyLoadedError);
    } finally {
      await otherDatabase.shutdown();
    }
    expect(await demo.status(scope(companyA))).toEqual({ loaded: true, records: 18 });
    // F2-FIX16: mais o cliente e o item de demonstração do lote anterior que ficaram por uso real.
    expect(countBy(await domainRows(companyA))).toEqual({ parties: 7, catalog_items: 6, crm_opportunities: 3, sales_documents: 2 });
  });

  it('empresa ainda sem configurações: a carga cria a linha, o funil padrão e usa o conjunto padrão (misto)', async () => {
    const result = await demo.load(scope(companyNoSettings));
    expect(result).toMatchObject({ created: 18, branch: null });
    expect(await onboardingState(companyNoSettings)).toMatchObject({ demoBatchId: result.batchId });
    const types = new Set((await domainRows(companyNoSettings)).filter((row) => row.tbl === 'catalog_items').map((row) => row.extra));
    expect(types).toEqual(new Set(['produto', 'servico']));
    const pipelines = await fixtures.query('SELECT name, is_default FROM public.crm_pipelines WHERE tenant_id = $1 AND company_id = $2', [tenantId, companyNoSettings]);
    expect(pipelines.rows).toEqual([{ name: 'Funil de vendas', is_default: true }]);
  });
});
