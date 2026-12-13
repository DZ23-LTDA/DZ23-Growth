import { fileURLToPath } from 'node:url';

import Fastify from 'fastify';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { fiscalReferenceRouteAccess } from '../api/src/access-control/route-inventory/f2-tabelas-fiscais.js';
import {
  FISCAL_REFERENCE_RATE_LIMIT_PER_MINUTE,
  FiscalReferenceRateLimiter,
  InMemoryFiscalReferenceRepository,
  readFiscalReferenceDirectory,
} from '../api/src/fiscal-reference/index.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerFiscalReferenceRoutes } from '../api/src/plugins/fiscal-reference.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { FiscalReferenceRow } from '../api/src/fiscal-reference/index.js';
import '../api/src/plugins/auth.js';

/*
 * F2-A5: consulta das tabelas fiscais de referência, sem banco (o SQL real está em
 * fiscal-reference.integration.test.ts). Dados: a amostra oficial de 50 linhas por tabela
 * (tests/fixtures/tabelas-fiscais), lida pelo mesmo leitor do script de importação.
 *   - sem sessão 401; `q` com 1 caractere 400; tipo desconhecido 400;
 *   - "arroz" devolve NCM 1006.xx (até 20, só { code, description });
 *   - código exato: { code, description, valid }; inexistente 404 FISCAL_CODE_NOT_FOUND;
 *   - 31ª chamada do mesmo usuário no minuto: 429 com Retry-After (outro usuário segue).
 */
const fixtures = fileURLToPath(new URL('./fixtures/tabelas-fiscais/', import.meta.url));
const TODAY = new Date('2026-12-01T15:00:00.000Z'); // 12h em Brasília

let sampleRows: FiscalReferenceRow[] = [];
beforeAll(async () => {
  sampleRows = (await readFiscalReferenceDirectory(fixtures)).tables.flatMap((table) => table.rows);
});

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

async function buildFixture(options: { rows?: FiscalReferenceRow[]; now?: () => Date } = {}) {
  const repository = new InMemoryFiscalReferenceRepository(options.rows ?? sampleRows);
  const app = Fastify();
  apps.push(app);
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.addHook('onRequest', async (request) => {
    const userId = request.headers['x-test-user'];
    if (typeof userId !== 'string') return;
    request.authenticated = true;
    const tenantId = request.headers['x-test-no-tenant'] ? undefined : 'tenant-a5';
    request.actor = { id: userId, role: 'operator', tenantId, companyId: 'empresa-a', companyIds: ['empresa-a'] } as FastifyRequest['actor'];
  });
  await registerErrorHandlerPlugin(app);
  await registerFiscalReferenceRoutes(app, {
    repository,
    rateLimiter: new FiscalReferenceRateLimiter(),
    now: options.now ?? (() => TODAY),
  });
  await app.ready();
  return { app, repository };
}

const as = (userId = 'user-1') => ({ 'x-test-user': userId });

describe('GET /api/lookups/fiscal-codes (F2-A5)', () => {
  it('sem sessão responde 401 nas duas rotas e não consulta a tabela', async () => {
    const { app, repository } = await buildFixture();
    const search = await app.inject({ method: 'GET', url: '/api/lookups/fiscal-codes?type=ncm&q=arroz' });
    const detail = await app.inject({ method: 'GET', url: '/api/lookups/fiscal-codes/ncm/10063021' });
    expect(search.statusCode).toBe(401);
    expect(detail.statusCode).toBe(401);
    expect(repository.calls).toBe(0);
  });

  it('sessão sem inquilino responde 403 FISCAL_CODE_TENANT_REQUIRED e não lê a tabela (o RLS exige escopo)', async () => {
    const { app, repository } = await buildFixture();
    const response = await app.inject({ method: 'GET', url: '/api/lookups/fiscal-codes?type=ncm&q=arroz', headers: { ...as(), 'x-test-no-tenant': '1' } });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'FISCAL_CODE_TENANT_REQUIRED' } });
    expect(repository.calls).toBe(0);
  });

  it('q com 1 caractere responde 400 FISCAL_CODE_QUERY_TOO_SHORT', async () => {
    const { app, repository } = await buildFixture();
    const response = await app.inject({ method: 'GET', url: '/api/lookups/fiscal-codes?type=ncm&q=a', headers: as() });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: 'FISCAL_CODE_QUERY_TOO_SHORT' } });
    expect(response.json().error.message).toMatch(/2/u);
    expect(repository.calls).toBe(0);
  });

  it('q longo demais ou repetido e tipo desconhecido/ausente respondem 400', async () => {
    const { app } = await buildFixture();
    const long = await app.inject({ method: 'GET', url: `/api/lookups/fiscal-codes?type=ncm&q=${'a'.repeat(81)}`, headers: as() });
    expect(long.json()).toMatchObject({ error: { code: 'FISCAL_CODE_QUERY_TOO_LONG' } });
    const twice = await app.inject({ method: 'GET', url: '/api/lookups/fiscal-codes?type=ncm&q=arroz&q=feijao', headers: as() });
    expect(twice.json()).toMatchObject({ error: { code: 'FISCAL_CODE_QUERY_INVALID' } });
    // F4-B6: CFOP e os demais tipos da B1 agora são tipos válidos (fiscal-reference-on-date.test.ts); "xyz" segue inválido.
    for (const url of ['/api/lookups/fiscal-codes?type=xyz&q=arroz', '/api/lookups/fiscal-codes?q=arroz', '/api/lookups/fiscal-codes/xyz/5102']) {
      const response = await app.inject({ method: 'GET', url, headers: as() });
      expect(response.statusCode, url).toBe(400);
      expect(response.json(), url).toMatchObject({ error: { code: 'FISCAL_CODE_TYPE_INVALID' } });
    }
  });

  it('busca "arroz" no NCM devolve os 1006.xx, só código e descrição, no máximo 20', async () => {
    const { app } = await buildFixture();
    const response = await app.inject({ method: 'GET', url: '/api/lookups/fiscal-codes?type=ncm&q=arroz', headers: as() });
    expect(response.statusCode).toBe(200);
    const items = response.json().data.items as Array<Record<string, unknown>>;
    expect(items.length).toBeGreaterThanOrEqual(10);
    expect(items.length).toBeLessThanOrEqual(20);
    expect(items.map((item) => item.code)).toEqual(expect.arrayContaining(['10061010', '10063021', '10064000']));
    // F4-B6: cada item diz de quando a quando vale e de qual versão da fonte veio.
    for (const item of items) expect(Object.keys(item).sort()).toEqual(['code', 'description', 'sourceVersion', 'validFrom', 'validTo']);
    expect(response.json().data.validOn).toBe('2026-12-01');
    expect(items.find((item) => item.code === '10063021')?.description).toMatch(/^Arroz › .*Não parboilizado › Polido ou brunido$/u);
  });

  it('busca ignora acento e caixa, exige todas as palavras e aceita prefixo de código com máscara', async () => {
    const { app } = await buildFixture();
    const words = await app.inject({ method: 'GET', url: `/api/lookups/fiscal-codes?type=ncm&q=${encodeURIComponent('NAO parboilizado quebrado')}`, headers: as() });
    expect(words.json().data.items).toEqual([]);
    const accents = await app.inject({ method: 'GET', url: `/api/lookups/fiscal-codes?type=ncm&q=${encodeURIComponent('nao parboilizado')}`, headers: as() });
    expect((accents.json().data.items as Array<{ code: string }>).map((item) => item.code)).toEqual(['10061092', '10062020', '10063021', '10063029']);
    const prefix = await app.inject({ method: 'GET', url: '/api/lookups/fiscal-codes?type=ncm&q=1006.30', headers: as() });
    expect((prefix.json().data.items as Array<{ code: string }>).map((item) => item.code)).toEqual(['10063011', '10063019', '10063021', '10063029']);
  });

  it('busca no tipo certo: "construção" acha NBS, não NCM; curinga do LIKE é texto literal', async () => {
    const { app } = await buildFixture();
    const nbs = await app.inject({ method: 'GET', url: `/api/lookups/fiscal-codes?type=nbs&q=${encodeURIComponent('construção de edificações')}`, headers: as() });
    expect((nbs.json().data.items as Array<{ code: string }>).length).toBeGreaterThan(0);
    for (const item of nbs.json().data.items as Array<{ code: string }>) expect(item.code).toMatch(/^\d{9}$/u);
    const wildcard = await app.inject({ method: 'GET', url: `/api/lookups/fiscal-codes?type=ncm&q=${encodeURIComponent('_%')}`, headers: as() });
    expect(wildcard.statusCode).toBe(200);
    expect(wildcard.json().data.items).toEqual([]);
  });

  it('código exato devolve { code, description, valid, validOn, validFrom, validTo, sourceVersion }; a máscara é aceita', async () => {
    const { app } = await buildFixture();
    const response = await app.inject({ method: 'GET', url: '/api/lookups/fiscal-codes/ncm/1006.30.21', headers: as() });
    expect(response.statusCode).toBe(200);
    expect(response.json().data).toEqual({
      code: '10063021',
      description: expect.stringMatching(/Polido ou brunido$/u),
      valid: true,
      validOn: '2026-12-01',
      validFrom: '2022-04-01',
      validTo: null,
      sourceVersion: expect.stringContaining('NCM vigente'),
    });
  });

  it('cClassTrib com duas vigências: hoje vale a de 2026; código que só começa em 2027 vem com valid false', async () => {
    const { app } = await buildFixture();
    const current = await app.inject({ method: 'GET', url: '/api/lookups/fiscal-codes/cclasstrib/000001', headers: as() });
    expect(current.json().data).toMatchObject({ code: '000001', description: 'Situações tributadas integralmente pelo IBS e CBS.', valid: true, validFrom: '2026-01-01' });
    const future = await app.inject({ method: 'GET', url: '/api/lookups/fiscal-codes/cclasstrib/000005', headers: as() });
    expect(future.statusCode).toBe(200);
    expect(future.json().data).toMatchObject({ code: '000005', description: 'Consumo do bem pelo fabricante', valid: false });
    // Em 2027 a classificação de 2027 passa a valer.
    const { app: later } = await buildFixture({ now: () => new Date('2027-01-01T03:00:00.000Z') });
    const next = await later.inject({ method: 'GET', url: '/api/lookups/fiscal-codes/cclasstrib/000001', headers: as() });
    expect(next.json().data).toMatchObject({ code: '000001', description: 'Primeiro fornecimento a qualquer título de bem', valid: true, validOn: '2027-01-01' });
  });

  it('código encerrado (valid_to no passado) vem com valid false; a data usa o fuso de Brasília', async () => {
    const rows: FiscalReferenceRow[] = [{
      type: 'cest', code: '0100100', description: 'Catalisadores', validFrom: '2018-01-01', validTo: '2026-11-30',
      source: 'teste', sourceVersion: 'teste',
    }];
    // 01/12 às 01h UTC ainda é 30/11 em Brasília: vale até o fim do dia 30.
    const { app: lastDay } = await buildFixture({ rows, now: () => new Date('2026-12-01T01:00:00.000Z') });
    expect((await lastDay.inject({ method: 'GET', url: '/api/lookups/fiscal-codes/cest/01.001.00', headers: as() })).json().data.valid).toBe(true);
    const { app: after } = await buildFixture({ rows, now: () => new Date('2026-12-01T12:00:00.000Z') });
    expect((await after.inject({ method: 'GET', url: '/api/lookups/fiscal-codes/cest/01.001.00', headers: as() })).json().data.valid).toBe(false);
  });

  it('código inexistente responde 404 FISCAL_CODE_NOT_FOUND; formato inválido 400 FISCAL_CODE_INVALID', async () => {
    const { app } = await buildFixture();
    const missing = await app.inject({ method: 'GET', url: '/api/lookups/fiscal-codes/ncm/99999999', headers: as() });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: { code: 'FISCAL_CODE_NOT_FOUND' } });
    const invalid = await app.inject({ method: 'GET', url: '/api/lookups/fiscal-codes/ncm/1006', headers: as() });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ error: { code: 'FISCAL_CODE_INVALID' } });
  });

  it(`a ${FISCAL_REFERENCE_RATE_LIMIT_PER_MINUTE + 1}ª chamada do mesmo usuário no minuto responde 429 com Retry-After; outro usuário segue`, async () => {
    expect(FISCAL_REFERENCE_RATE_LIMIT_PER_MINUTE).toBe(30);
    const { app } = await buildFixture();
    for (let call = 1; call <= 30; call += 1) {
      // As duas rotas contam no mesmo limite.
      const url = call % 2 ? '/api/lookups/fiscal-codes?type=ncm&q=arroz' : '/api/lookups/fiscal-codes/ncm/10063021';
      expect((await app.inject({ method: 'GET', url, headers: as('user-1') })).statusCode, `chamada ${call}`).toBe(200);
    }
    const blocked = await app.inject({ method: 'GET', url: '/api/lookups/fiscal-codes?type=ncm&q=arroz', headers: as('user-1') });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toMatchObject({ error: { code: 'FISCAL_CODE_RATE_LIMITED' } });
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    const other = await app.inject({ method: 'GET', url: '/api/lookups/fiscal-codes?type=ncm&q=arroz', headers: as('user-2') });
    expect(other.statusCode).toBe(200);
  });

  it('tabela vazia: busca devolve lista vazia e código bem formado 404 (o catálogo valida só o formato)', async () => {
    const { app, repository } = await buildFixture({ rows: [] });
    expect((await app.inject({ method: 'GET', url: '/api/lookups/fiscal-codes?type=ncm&q=arroz', headers: as() })).json().data.items).toEqual([]);
    expect((await app.inject({ method: 'GET', url: '/api/lookups/fiscal-codes/ncm/10063021', headers: as() })).statusCode).toBe(404);
    expect(await repository.hasAny('ncm')).toBe(false);
  });
});

describe('inventário de acesso do fragmento f2-tabelas-fiscais', () => {
  it('as duas rotas são `member` com o motivo de consulta de tabela pública', () => {
    expect(fiscalReferenceRouteAccess.name).toBe('f2-tabelas-fiscais');
    expect(Object.keys(fiscalReferenceRouteAccess.routes).sort()).toEqual([
      'GET /api/lookups/fiscal-codes',
      'GET /api/lookups/fiscal-codes/:type/:code',
    ]);
    for (const decision of Object.values(fiscalReferenceRouteAccess.routes)) {
      expect(decision).toMatchObject({ kind: 'member' });
      expect(decision.kind === 'member' ? decision.reason : '').toMatch(/tabela pública, nada da empresa/u);
    }
  });
});
