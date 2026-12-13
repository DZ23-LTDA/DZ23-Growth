import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';

import { postgresCatalogBackend } from '../api/src/catalog/catalog.service.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FiscalReferenceService, PostgresFiscalReferenceRepository } from '../api/src/fiscal-reference/index.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerFiscalReferenceRoutes } from '../api/src/plugins/fiscal-reference.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import '../api/src/plugins/auth.js';

/*
 * F4-B6 no Postgres real (banco descartável dz23_f4_b6, como dz23_app com RLS):
 *   - sem `on`, a API usa o dia da empresa lido de `companies.timezone` (empresa em São Paulo e empresa em Noronha
 *     veem dias diferentes no mesmo instante), não o do servidor;
 *   - código encerrado vale no último dia e não vale no dia seguinte; a vigência certa vem pela data;
 *   - os tipos novos (CFOP, IBGE com pai) respondem com início, fim e versão da fonte;
 *   - o catálogo (backend Postgres) lê o fuso da empresa.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const run = randomUUID().slice(0, 8);
const tenantId = randomUUID();
const companySaoPaulo = randomUUID();
const companyNoronha = randomUUID();
const SOURCE = `SINTETICO-B6-${run}`;

describeWithDatabase('F4-B6: consulta de códigos fiscais pela data do fato no PostgreSQL', () => {
  let admin: Pool;
  let database: DatabaseService;
  const apps: FastifyInstance[] = [];

  async function insert(type: string, code: string, description: string, validFrom: string, validTo: string | null, extra: { parent?: string; version?: string } = {}) {
    await admin.query(
      `INSERT INTO public.fiscal_reference_codes (code_type, code, description, valid_from, valid_to, source, source_version, parent_code)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [type, code, `${description} SINTETICO`, validFrom, validTo, SOURCE, extra.version ?? `${SOURCE}-v1`, extra.parent ?? null],
    );
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: migrationUrl, max: 3 });
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '5', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query('INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, $3, $4)', [tenantId, `b6-${run}`, 'Inquilino B6', 'active']);
    await admin.query(
      `INSERT INTO public.companies (id, tenant_id, slug, name, status, timezone) VALUES ($1, $3, $4, 'Empresa SP B6', 'active', 'America/Sao_Paulo'), ($2, $3, $5, 'Empresa Noronha B6', 'active', 'America/Noronha')`,
      [companySaoPaulo, companyNoronha, tenantId, `b6-sp-${run}`, `b6-fn-${run}`],
    );
    await insert('ncm', '22021000', 'Água com adição de açúcar', '2020-01-01', '2026-12-31');
    await insert('ncm', '22030000', 'Cerveja de malte', '2020-01-01', '2026-06-30');
    await insert('cclasstrib', '000001', 'Tributação integral (2026)', '2026-01-01', '2026-12-31', { parent: '000' });
    await insert('cclasstrib', '000001', 'Tributação integral (2027)', '2027-01-01', null, { parent: '000', version: `${SOURCE}-v2` });
    await insert('cfop', '5102', 'Venda de mercadoria adquirida', '2000-01-01', null);
    await insert('uf', 'SP', 'São Paulo', '2000-01-01', null);
    await insert('ibge_municipio', '3550308', 'São Paulo', '2000-01-01', null, { parent: 'SP' });
  }, 60_000);

  afterEach(async () => {
    while (apps.length) await apps.pop()!.close();
  });

  afterAll(async () => {
    await database?.shutdown();
    if (admin) {
      await admin.query('DELETE FROM public.fiscal_reference_codes WHERE source = $1', [SOURCE]).catch(() => undefined);
      await admin.query('DELETE FROM public.companies WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
      await admin.query('DELETE FROM public.tenants WHERE id = $1', [tenantId]).catch(() => undefined);
      await admin.end();
    }
  });

  async function buildApp(now?: () => Date) {
    const app = Fastify();
    apps.push(app);
    app.decorate('database', database);
    app.decorateRequest('authenticated', false);
    app.decorateRequest('actor', undefined);
    app.addHook('onRequest', async (request) => {
      const companyId = request.headers['x-test-company'];
      if (typeof companyId !== 'string') return;
      request.authenticated = true;
      request.actor = { id: `user-${run}`, role: 'operator', tenantId, companyId, companyIds: [companyId] } as FastifyRequest['actor'];
    });
    await registerErrorHandlerPlugin(app);
    await registerFiscalReferenceRoutes(app, now ? { now } : {});
    await app.ready();
    return app;
  }

  const as = (companyId: string) => ({ 'x-test-company': companyId });

  it('sem on, o dia vem do fuso da empresa lido do banco: o mesmo instante dá dias diferentes', async () => {
    const app = await buildApp(() => new Date('2027-01-01T02:00:00.000Z'));
    const saoPaulo = await app.inject({ method: 'GET', url: '/api/lookups/fiscal-codes/ncm/2202.10.00', headers: as(companySaoPaulo) });
    expect(saoPaulo.statusCode, saoPaulo.body).toBe(200);
    expect(saoPaulo.json().data).toMatchObject({ valid: true, validOn: '2026-12-31', validTo: '2026-12-31' });
    const noronha = await app.inject({ method: 'GET', url: '/api/lookups/fiscal-codes/ncm/2202.10.00', headers: as(companyNoronha) });
    expect(noronha.json().data).toMatchObject({ valid: false, validOn: '2027-01-01' });
    const search = `/api/lookups/fiscal-codes?type=ncm&q=${encodeURIComponent('agua com adicao')}`;
    expect((await app.inject({ method: 'GET', url: search, headers: as(companySaoPaulo) })).json().data.items.map((item: { code: string }) => item.code)).toEqual(['22021000']);
    expect((await app.inject({ method: 'GET', url: search, headers: as(companyNoronha) })).json().data.items).toEqual([]);
  });

  it('código encerrado em 2026-06-30 vale em 2026-06-30 e não vale em 2026-07-01 (SQL real)', async () => {
    const app = await buildApp();
    const lastDay = await app.inject({ method: 'GET', url: '/api/lookups/fiscal-codes/ncm/22030000?on=2026-06-30', headers: as(companySaoPaulo) });
    expect(lastDay.json().data).toMatchObject({ valid: true, validOn: '2026-06-30', validFrom: '2020-01-01', validTo: '2026-06-30', sourceVersion: `${SOURCE}-v1` });
    const nextDay = await app.inject({ method: 'GET', url: '/api/lookups/fiscal-codes/ncm/22030000?on=2026-07-01', headers: as(companySaoPaulo) });
    expect(nextDay.json().data).toMatchObject({ valid: false, validOn: '2026-07-01', validTo: '2026-06-30' });
  });

  it('a vigência certa vem pela data e os tipos novos respondem com início, fim e versão da fonte', async () => {
    const app = await buildApp();
    const get = async (url: string) => (await app.inject({ method: 'GET', url, headers: as(companySaoPaulo) })).json().data;
    expect(await get('/api/lookups/fiscal-codes/cclasstrib/000001?on=2026-12-31')).toMatchObject({ description: 'Tributação integral (2026) SINTETICO', sourceVersion: `${SOURCE}-v1`, validTo: '2026-12-31' });
    expect(await get('/api/lookups/fiscal-codes/cclasstrib/000001?on=2027-01-01')).toMatchObject({ description: 'Tributação integral (2027) SINTETICO', sourceVersion: `${SOURCE}-v2`, validTo: null });
    expect(await get('/api/lookups/fiscal-codes/cfop/5.102?on=2026-12-10')).toMatchObject({ code: '5102', valid: true, validFrom: '2000-01-01' });
    expect(await get('/api/lookups/fiscal-codes/ibge_municipio/3550308?on=2026-12-10')).toMatchObject({ code: '3550308', valid: true });
    expect(await get('/api/lookups/fiscal-codes/uf/sp?on=2026-12-10')).toMatchObject({ code: 'SP', valid: true });
    const cfop = await get('/api/lookups/fiscal-codes?type=cfop&q=5&on=2026-12-10');
    expect(cfop).toMatchObject({ validOn: '2026-12-10', items: [{ code: '5102', sourceVersion: `${SOURCE}-v1`, validFrom: '2000-01-01', validTo: null }] });
  });

  it('o serviço exige a data também sobre o Postgres e informa a carga de cada tipo', async () => {
    const service = new FiscalReferenceService({ repository: new PostgresFiscalReferenceRepository(database) });
    await expect(service.lookup({ tenantId }, { type: 'cfop', code: '5102', on: undefined })).rejects.toMatchObject({ code: 'FISCAL_CODE_DATE_REQUIRED' });
    expect(await service.hasTable({ tenantId }, 'cfop')).toBe(true);
    expect(await service.hasTable({ tenantId }, 'ind_op')).toBe(false);
  });

  it('o catálogo lê o fuso da empresa no banco (dz23_app, RLS da empresa)', async () => {
    const backend = postgresCatalogBackend(database);
    expect(await backend.businessTimeZone!({ tenantId, companyId: companySaoPaulo })).toBe('America/Sao_Paulo');
    expect(await backend.businessTimeZone!({ tenantId, companyId: companyNoronha })).toBe('America/Noronha');
  });
});
