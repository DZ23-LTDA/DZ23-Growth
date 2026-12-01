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
 * F1-F3 no Postgres real (banco descartável dz23_f1_f3), com o papel da aplicação (dz23_app) e RLS:
 *   - carregar grava 18 registros com data.__demo = true e o lote, e onboarding_state.demoBatchId
 *     (sem apagar o resto do jsonb); carregar de novo é 409; duas cargas ao mesmo tempo viram uma;
 *   - as missões ignoram a demonstração; a busca devolve isDemo: true;
 *   - remover apaga (deleted_at) SÓ o lote atual: contato real, lote antigo, "__demo" em texto e
 *     registro real com o lote forjado ficam;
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

describeWithDatabase('dados de demonstração no banco real com RLS (F1-F3)', () => {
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

  async function activeRows(companyId: string) {
    const result = await fixtures.query<{ id: string; resource: string; data: Record<string, unknown> }>(
      `SELECT id::text, resource, data FROM public.workspace_records
       WHERE tenant_id = $1 AND company_id = $2 AND deleted_at IS NULL ORDER BY created_at, id`,
      [tenantId, companyId],
    );
    return result.rows;
  }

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
    missions = new OnboardingMissionsService({ repository: new PostgresMissionsRepository(database) });
    search = new SearchService({ repository: new PostgresSearchRepository(database), access: searchAccess });
    audit = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), ipSalt: 'sal-de-integracao-da-demonstracao-f3-32-caracteres', nodeEnv: 'test' });

    await fixtures.query('INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, $3, $4)', [tenantId, `f3-${run}`, 'Inquilino F3', 'active']);
    await fixtures.query(
      `INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES
         ($1, $4, $5, 'Empresa A F3', 'active'), ($2, $4, $6, 'Empresa B F3', 'active'), ($3, $4, $7, 'Empresa sem config F3', 'active')`,
      [companyA, companyB, companyNoSettings, tenantId, `f3-a-${run}`, `f3-b-${run}`, `f3-c-${run}`],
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
    realIds.contact = await record(companyA, 'contacts', { name: 'Cliente de verdade Joaquim' });
    realIds.oldBatch = await record(companyA, 'contacts', { name: 'Cliente Exemplo antigo', __demo: true, __demoBatchId: 'lote-antigo' });
    realIds.textFlag = await record(companyA, 'contacts', { name: 'Cliente com marca em texto', __demo: 'true' });
    realIds.contactB = await record(companyB, 'contacts', { name: 'Cliente de verdade da B' });
  }, 60_000);

  afterAll(async () => {
    await database?.shutdown();
    await fixtures?.end();
  });

  it('carregar: 18 registros do ramo, marcados com o lote; onboarding_state ganha demoBatchId e mantém o resto', async () => {
    const result = await demo.load(scope(companyA), trail(companyA, 'demo.load'));
    expect(result).toMatchObject({ created: 18, branch: 'comercio' });

    const demoRows = (await activeRows(companyA)).filter((row) => row.data.__demoBatchId === result.batchId);
    expect(demoRows).toHaveLength(18);
    expect(demoRows.every((row) => row.data.__demo === true)).toBe(true);
    const byResource = Object.fromEntries(['contacts', 'products', 'tasks', 'calendar', 'deals'].map((resource) => [
      resource, demoRows.filter((row) => row.resource === resource).length,
    ]));
    expect(byResource).toEqual({ contacts: 5, products: 5, tasks: 3, calendar: 2, deals: 3 });
    expect(demoRows.filter((row) => row.resource === 'products').every((row) => row.data.catalogType === 'product')).toBe(true);

    expect(await onboardingState(companyA)).toEqual({ dismissedMissions: ['whatsapp'], outraChave: 1, demoBatchId: result.batchId });
    expect(await demo.status(scope(companyA))).toEqual({ loaded: true, records: 18 });

    const events = await auditActions(companyA);
    expect(events).toEqual([expect.objectContaining({ action: 'demo.load', resource: 'onboarding', record_id: result.batchId, actor_id: owner })]);
    // Produto de demonstração não abriu estoque.
    const stock = await fixtures.query('SELECT count(*)::int AS total FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2', [tenantId, companyA]);
    expect(stock.rows[0]).toEqual({ total: 0 });
  });

  it('carregar de novo: 409 e nada duplicado', async () => {
    await expect(demo.load(scope(companyA), trail(companyA, 'demo.load'))).rejects.toBeInstanceOf(DemoAlreadyLoadedError);
    expect((await activeRows(companyA)).filter((row) => row.data.__demo === true)).toHaveLength(19); // 18 + o lote antigo
    expect((await auditActions(companyA)).map((event) => event.action)).toEqual(['demo.load']);
  });

  it('as missões ignoram a demonstração (5 produtos e 3 compromissos de exemplo não concluem nada)', async () => {
    const response = await missions.list({ tenantId, companyId: companyA, businessUnitIds: [] });
    const status = Object.fromEntries(response.missions.map((mission) => [mission.id, mission.status]));
    expect(status).toMatchObject({ primeiro_cliente: 'feita', primeiro_produto: 'a_fazer', primeira_venda_caixa: 'a_fazer' });
    expect(response).toMatchObject({ done: 1, total: 5 });
  });

  it('a busca devolve a demonstração sempre com isDemo: true (com o selo), e o real sem', async () => {
    const results = (await search.search({ tenantId, companyId: companyA, actorId: owner, query: 'Cliente', businessUnitIds: [] })).results;
    const demoContacts = results.filter((result) => /^Cliente Exemplo \d$/u.test(result.title));
    expect(demoContacts.length).toBeGreaterThan(0);
    expect(demoContacts.every((result) => result.isDemo === true)).toBe(true);
    // A busca limita resultados por tipo: o contato real é buscado pelo nome dele.
    const realResults = (await search.search({ tenantId, companyId: companyA, actorId: owner, query: 'Joaquim', businessUnitIds: [] })).results;
    const real = realResults.find((result) => result.id === realIds.contact);
    expect(real).toBeDefined();
    expect(real).not.toHaveProperty('isDemo');
  });

  it('não vaza entre empresas: a B não vê a demonstração da A, remover na B não toca na A, e a B carrega a dela', async () => {
    expect(await demo.status(scope(companyB))).toEqual({ loaded: false, records: 0 });
    expect((await activeRows(companyB)).filter((row) => row.data.__demo === true)).toEqual([]);
    const searchB = await search.search({ tenantId, companyId: companyB, actorId: owner, query: 'Exemplo', businessUnitIds: [] });
    expect(searchB.results).toEqual([]);

    expect(await demo.remove(scope(companyB), trail(companyB, 'demo.remove'))).toEqual({ removed: 0 });
    expect(await demo.status(scope(companyA))).toEqual({ loaded: true, records: 18 });

    const loadedB = await demo.load(scope(companyB), trail(companyB, 'demo.load'));
    expect(loadedB).toMatchObject({ created: 18, branch: 'servicos' });
    const rowsB = (await activeRows(companyB)).filter((row) => row.data.__demo === true);
    expect(rowsB.filter((row) => row.resource === 'products').every((row) => row.data.catalogType === 'service')).toBe(true);
    // A trilha da B ficou na B.
    expect((await auditActions(companyB)).map((event) => event.action)).toEqual(['demo.load']);
    expect((await auditActions(companyA)).map((event) => event.action)).toEqual(['demo.load']);
  });

  it('remover apaga só os 18 do lote atual: dado real nunca é apagado (nem o lote antigo, nem marca em texto, nem lote forjado)', async () => {
    const state = await onboardingState(companyA);
    const batchId = String(state?.demoBatchId);
    // Registro real com o lote atual "forjado", mas sem __demo: não pode sair.
    realIds.forged = await record(companyA, 'contacts', { name: 'Cliente real com lote copiado', __demoBatchId: batchId });
    // Registro de outro recurso com a marca e o lote atual (não é recurso de demonstração): fica.
    realIds.otherResource = await record(companyA, 'finance', { description: 'Lançamento real', __demo: true, __demoBatchId: batchId });

    expect(await demo.remove(scope(companyA), trail(companyA, 'demo.remove'))).toEqual({ removed: 18 });

    const remaining = await activeRows(companyA);
    expect(remaining.map((row) => row.id).sort()).toEqual(
      [realIds.contact, realIds.oldBatch, realIds.textFlag, realIds.forged, realIds.otherResource].sort(),
    );
    expect(await onboardingState(companyA)).toEqual({ dismissedMissions: ['whatsapp'], outraChave: 1 });
    expect(await demo.status(scope(companyA))).toEqual({ loaded: false, records: 0 });
    // Remoção lógica: as linhas continuam, com deleted_at.
    const deleted = await fixtures.query(
      `SELECT count(*)::int AS total FROM public.workspace_records
       WHERE tenant_id = $1 AND company_id = $2 AND deleted_at IS NOT NULL AND data ->> '__demoBatchId' = $3`,
      [tenantId, companyA, batchId],
    );
    expect(deleted.rows[0]).toEqual({ total: 18 });
    // A da B segue inteira, e o contato real da B também.
    expect(await demo.status(scope(companyB))).toEqual({ loaded: true, records: 18 });
    expect((await activeRows(companyB)).map((row) => row.id)).toContain(realIds.contactB);

    const events = await auditActions(companyA);
    expect(events.map((event) => event.action)).toEqual(['demo.load', 'demo.remove']);
    expect(events[1]).toMatchObject({ resource: 'onboarding', record_id: batchId, actor_id: owner });

    // Remover de novo: 0, sem novo evento.
    expect(await demo.remove(scope(companyA), trail(companyA, 'demo.remove'))).toEqual({ removed: 0 });
    expect((await auditActions(companyA)).map((event) => event.action)).toEqual(['demo.load', 'demo.remove']);
  });

  it('se a trilha falhar, a carga é desfeita (nada de demonstração sem registro na auditoria)', async () => {
    const failing: DemoWrittenHook<DemoLoadResult> = async () => { throw new Error('trilha fora do ar (simulado)'); };
    await expect(demo.load(scope(companyA), failing)).rejects.toThrow(/trilha fora do ar/u);
    expect(await demo.status(scope(companyA))).toEqual({ loaded: false, records: 0 });
    expect((await onboardingState(companyA))?.demoBatchId).toBeUndefined();
    expect((await activeRows(companyA)).filter((row) => row.data.__demo === true)).toHaveLength(2); // lote antigo + outro recurso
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
    expect((await activeRows(companyA)).filter((row) => row.data.__demo === true)).toHaveLength(20); // 18 + lote antigo + outro recurso
  });

  it('empresa ainda sem configurações: a carga cria a linha e usa o conjunto padrão (misto)', async () => {
    const result = await demo.load(scope(companyNoSettings));
    expect(result).toMatchObject({ created: 18, branch: null });
    expect(await onboardingState(companyNoSettings)).toEqual({ demoBatchId: result.batchId });
    const types = new Set((await activeRows(companyNoSettings)).filter((row) => row.resource === 'products').map((row) => row.data.catalogType));
    expect(types).toEqual(new Set(['product', 'service']));
  });
});
