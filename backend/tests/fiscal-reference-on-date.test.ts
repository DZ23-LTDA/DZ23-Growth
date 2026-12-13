import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FISCAL_CODE_TYPES } from '../shared/src/fiscal-codes.js';
import {
  FiscalReferenceRateLimiter,
  FiscalReferenceService,
  InMemoryFiscalReferenceRepository,
} from '../api/src/fiscal-reference/index.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerFiscalReferenceRoutes } from '../api/src/plugins/fiscal-reference.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { FiscalReferenceRow } from '../api/src/fiscal-reference/index.js';
import '../api/src/plugins/auth.js';

/*
 * F4-B6 (REQ-F4-020, REQ-F4-029): a consulta de códigos fiscais passa a ser pela DATA DO FATO (`on`), nunca pelo
 * relógio do servidor. Sem `on` a API usa o dia da empresa da sessão (fuso da empresa); o serviço exige `on`.
 * Sem banco: tabela em memória com linhas SINTETICO (o SQL está em fiscal-reference.integration.test.ts).
 */
const TENANT = 'tenant-a5';
const COMPANY = 'empresa-a';
const VERSION = 'SINTETICO-v1';

function row(type: FiscalReferenceRow['type'], code: string, description: string, extra: Partial<FiscalReferenceRow> = {}): FiscalReferenceRow {
  return { type, code, description: `${description} SINTETICO`, validFrom: '2000-01-01', validTo: null, source: 'SINTETICO', sourceVersion: VERSION, ...extra };
}

const rows: FiscalReferenceRow[] = [
  row('ncm', '10063021', 'Arroz polido'),
  // Encerrado no último dia de junho de 2026.
  row('ncm', '22030000', 'Cerveja de malte', { validFrom: '2020-01-01', validTo: '2026-06-30' }),
  // Encerra no último dia do ano: o dia da empresa decide se ainda vale.
  row('ncm', '22021000', 'Água com adição de açúcar', { validFrom: '2020-01-01', validTo: '2026-12-31' }),
  // Duas vigências do mesmo código.
  row('cclasstrib', '000001', 'Tributação integral (2026)', { validFrom: '2026-01-01', validTo: '2026-12-31', parentCode: '000' }),
  row('cclasstrib', '000001', 'Tributação integral (2027)', { validFrom: '2027-01-01', sourceVersion: 'SINTETICO-v2', parentCode: '000' }),
  row('cfop', '5102', 'Venda de mercadoria adquirida'),
  row('cfop', '5405', 'Venda com substituição tributária', { validTo: '2020-12-31' }),
  row('cfop', '1102', 'Compra para comercialização'),
  row('cst_icms', '00', 'Tributada integralmente'),
  row('csosn', '102', 'Tributada sem permissão de crédito'),
  row('cst_ipi', '50', 'Saída tributada'),
  row('cst_pis_cofins', '01', 'Operação tributável com alíquota básica'),
  row('cst_ibscbs', '000', 'Tributação integral'),
  row('ibge_municipio', '3550308', 'São Paulo', { parentCode: 'SP' }),
  row('uf', 'SP', 'São Paulo'),
  row('lc116', '0107', 'Suporte técnico em informática'),
  row('tipi', '10063021', 'Arroz polido', { attributes: { aliquota_ppm: 0, nt: false } }),
  row('ind_op', '010101', 'Fornecimento com pagamento posterior'),
];

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

type FixtureOptions = {
  rows?: FiscalReferenceRow[];
  now?: () => Date;
  timeZoneOf?: (scope: { tenantId: string; companyId: string }) => Promise<string>;
};

async function buildFixture(options: FixtureOptions = {}) {
  const repository = new InMemoryFiscalReferenceRepository(options.rows ?? rows);
  const app = Fastify();
  apps.push(app);
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.addHook('onRequest', async (request) => {
    const userId = request.headers['x-test-user'];
    if (typeof userId !== 'string') return;
    request.authenticated = true;
    const companyId = request.headers['x-test-no-company'] ? undefined : COMPANY;
    request.actor = {
      id: userId, role: 'operator', tenantId: TENANT, companyId, companyIds: companyId ? [companyId] : [],
    } as FastifyRequest['actor'];
  });
  await registerErrorHandlerPlugin(app);
  await registerFiscalReferenceRoutes(app, {
    repository,
    rateLimiter: new FiscalReferenceRateLimiter(),
    ...(options.now ? { now: options.now } : {}),
    ...(options.timeZoneOf ? { timeZoneOf: options.timeZoneOf } : {}),
  });
  await app.ready();
  return { app, repository };
}

const as = { 'x-test-user': 'user-1' };
const get = (app: FastifyInstance, url: string, headers: Record<string, string> = as) => app.inject({ method: 'GET', url, headers });

describe('consulta de código fiscal pela data do fato (F4-B6)', () => {
  it('código encerrado em 2026-06-30 vale em 2026-06-30 e não vale em 2026-07-01', async () => {
    const { app } = await buildFixture();
    const lastDay = await get(app, '/api/lookups/fiscal-codes/ncm/2203.00.00?on=2026-06-30');
    expect(lastDay.statusCode).toBe(200);
    expect(lastDay.json().data).toEqual({
      code: '22030000',
      description: 'Cerveja de malte SINTETICO',
      valid: true,
      validOn: '2026-06-30',
      validFrom: '2020-01-01',
      validTo: '2026-06-30',
      sourceVersion: VERSION,
    });
    const nextDay = await get(app, '/api/lookups/fiscal-codes/ncm/2203.00.00?on=2026-07-01');
    expect(nextDay.statusCode).toBe(200);
    expect(nextDay.json().data).toMatchObject({ code: '22030000', valid: false, validOn: '2026-07-01', validTo: '2026-06-30' });
  });

  it('a vigência certa vem pela data: cada ano mostra a sua descrição, a sua versão de fonte e o seu início', async () => {
    const { app } = await buildFixture();
    const in2026 = (await get(app, '/api/lookups/fiscal-codes/cclasstrib/000001?on=2026-12-31')).json().data;
    expect(in2026).toMatchObject({ description: 'Tributação integral (2026) SINTETICO', valid: true, validFrom: '2026-01-01', validTo: '2026-12-31', sourceVersion: VERSION });
    const in2027 = (await get(app, '/api/lookups/fiscal-codes/cclasstrib/000001?on=2027-01-01')).json().data;
    expect(in2027).toMatchObject({ description: 'Tributação integral (2027) SINTETICO', valid: true, validFrom: '2027-01-01', validTo: null, sourceVersion: 'SINTETICO-v2' });
  });

  it('sem on usa o dia da empresa, não o do servidor', async () => {
    // 2027-01-01T02:00Z: em São Paulo ainda é 31/12/2026 (vale); em Fernando de Noronha (UTC-2) já é 01/01/2027.
    const now = () => new Date('2027-01-01T02:00:00.000Z');
    const timeZoneOf = vi.fn(async () => 'America/Sao_Paulo');
    const { app } = await buildFixture({ now, timeZoneOf });
    const saoPaulo = await get(app, '/api/lookups/fiscal-codes/ncm/22021000');
    expect(saoPaulo.json().data).toMatchObject({ valid: true, validOn: '2026-12-31' });
    expect(timeZoneOf).toHaveBeenCalledWith({ tenantId: TENANT, companyId: COMPANY });

    const { app: noronha } = await buildFixture({ now, timeZoneOf: async () => 'America/Noronha' });
    const answer = await get(noronha, '/api/lookups/fiscal-codes/ncm/22021000');
    expect(answer.json().data).toMatchObject({ valid: false, validOn: '2027-01-01' });
    // A busca segue a mesma regra: em Noronha o código já não é listado, em São Paulo ainda é.
    expect((await get(app, `/api/lookups/fiscal-codes?type=ncm&q=${encodeURIComponent('agua com adicao')}`)).json().data.items.map((item: { code: string }) => item.code)).toEqual(['22021000']);
    expect((await get(noronha, `/api/lookups/fiscal-codes?type=ncm&q=${encodeURIComponent('agua com adicao')}`)).json().data.items).toEqual([]);
  });

  it('com on na consulta o fuso da empresa nem é lido', async () => {
    const timeZoneOf = vi.fn(async () => 'America/Sao_Paulo');
    const { app } = await buildFixture({ timeZoneOf });
    const response = await get(app, '/api/lookups/fiscal-codes/ncm/22021000?on=2026-12-31');
    expect(response.json().data).toMatchObject({ valid: true, validOn: '2026-12-31' });
    expect(timeZoneOf).not.toHaveBeenCalled();
  });

  it('sem on e sem empresa na sessão recusa 400 FISCAL_CODE_DATE_REQUIRED em vez de usar o relógio do servidor', async () => {
    const { app, repository } = await buildFixture();
    for (const url of ['/api/lookups/fiscal-codes?type=ncm&q=arroz', '/api/lookups/fiscal-codes/ncm/10063021']) {
      const response = await get(app, url, { ...as, 'x-test-no-company': '1' });
      expect(response.statusCode, url).toBe(400);
      expect(response.json(), url).toMatchObject({ error: { code: 'FISCAL_CODE_DATE_REQUIRED' } });
    }
    expect(repository.calls).toBe(0);
    // Com a data explícita a mesma sessão consulta normalmente.
    expect((await get(app, '/api/lookups/fiscal-codes/ncm/10063021?on=2026-12-10', { ...as, 'x-test-no-company': '1' })).statusCode).toBe(200);
  });

  it('on fora do formato AAAA-MM-DD, inexistente ou repetido responde 400 FISCAL_CODE_DATE_INVALID e não lê a tabela', async () => {
    const { app, repository } = await buildFixture();
    for (const on of ['2026-02-30', '2026-13-01', '01/12/2026', '2026-1-1', 'hoje', '']) {
      for (const url of [`/api/lookups/fiscal-codes?type=ncm&q=arroz&on=${encodeURIComponent(on)}`, `/api/lookups/fiscal-codes/ncm/10063021?on=${encodeURIComponent(on)}`]) {
        const response = await get(app, url);
        expect(response.statusCode, url).toBe(400);
        expect(response.json(), url).toMatchObject({ error: { code: 'FISCAL_CODE_DATE_INVALID' } });
      }
    }
    const twice = await get(app, '/api/lookups/fiscal-codes/ncm/10063021?on=2026-01-01&on=2026-02-01');
    expect(twice.json()).toMatchObject({ error: { code: 'FISCAL_CODE_DATE_INVALID' } });
    expect(repository.calls).toBe(0);
  });

  it('o serviço exige on: sem ele a consulta falha em vez de assumir hoje', async () => {
    const repository = new InMemoryFiscalReferenceRepository(rows);
    const service = new FiscalReferenceService({ repository });
    const scope = { tenantId: TENANT };
    await expect(service.lookup(scope, { type: 'ncm', code: '10063021', on: undefined })).rejects.toMatchObject({ code: 'FISCAL_CODE_DATE_REQUIRED' });
    await expect(service.search(scope, { type: 'ncm', q: 'arroz', on: undefined })).rejects.toMatchObject({ code: 'FISCAL_CODE_DATE_REQUIRED' });
    await expect(service.lookup(scope, { type: 'ncm', code: '10063021', on: '2026-02-30' })).rejects.toMatchObject({ code: 'FISCAL_CODE_DATE_INVALID' });
    expect(repository.calls).toBe(0);
    await expect(service.lookup(scope, { type: 'ncm', code: '10063021', on: '2026-12-10' })).resolves.toMatchObject({ valid: true, validOn: '2026-12-10' });
  });

  it('consulta CFOP e IBGE pelos tipos novos', async () => {
    const { app } = await buildFixture();
    const cfop = await get(app, '/api/lookups/fiscal-codes/cfop/5.102?on=2026-12-10');
    expect(cfop.statusCode).toBe(200);
    expect(cfop.json().data).toMatchObject({ code: '5102', description: 'Venda de mercadoria adquirida SINTETICO', valid: true, sourceVersion: VERSION });
    const ibge = await get(app, '/api/lookups/fiscal-codes/ibge_municipio/3550308?on=2026-12-10');
    expect(ibge.statusCode).toBe(200);
    expect(ibge.json().data).toMatchObject({ code: '3550308', description: 'São Paulo SINTETICO', valid: true });
    // CFOP fora da forma e município com 6 dígitos são recusados com a dica do tipo.
    const badCfop = await get(app, '/api/lookups/fiscal-codes/cfop/4102?on=2026-12-10');
    expect(badCfop.statusCode).toBe(400);
    expect(badCfop.json()).toMatchObject({ error: { code: 'FISCAL_CODE_INVALID' } });
    expect(badCfop.json().error.message).toMatch(/começando em 1, 2, 3, 5, 6 ou 7/u);
    expect((await get(app, '/api/lookups/fiscal-codes/ibge_municipio/355030?on=2026-12-10')).json()).toMatchObject({ error: { code: 'FISCAL_CODE_INVALID' } });
  });

  it('todos os tipos da tabela respondem pelo código (com a máscara oficial quando existe)', async () => {
    const { app } = await buildFixture();
    const probes: Record<(typeof FISCAL_CODE_TYPES)[number], string> = {
      ncm: '1006.30.21', cest: '', nbs: '', cclasstrib: '000001', cfop: '5.102', cst_icms: '00', csosn: '102', cst_ipi: '50',
      cst_pis_cofins: '01', cst_ibscbs: '000', ibge_municipio: '3550308', uf: 'sp', lc116: '01.07', tipi: '1006.30.21', ind_op: '010101',
    };
    for (const type of FISCAL_CODE_TYPES) {
      const code = probes[type];
      if (!code) continue; // CEST e NBS não têm linha neste conjunto
      const response = await get(app, `/api/lookups/fiscal-codes/${type}/${encodeURIComponent(code)}?on=2026-12-10`);
      expect(response.statusCode, `${type} ${code}`).toBe(200);
      expect(response.json().data, type).toMatchObject({ valid: true, validOn: '2026-12-10', sourceVersion: expect.stringMatching(/^SINTETICO/u) });
    }
    expect((await get(app, '/api/lookups/fiscal-codes/uf/SP?on=2026-12-10')).json().data.code).toBe('SP');
  });

  it('busca nos tipos novos só traz o que vale na data, com início, fim e versão da fonte', async () => {
    const { app } = await buildFixture();
    const in2026 = await get(app, `/api/lookups/fiscal-codes?type=cfop&q=${encodeURIComponent('venda')}&on=2026-01-01`);
    expect(in2026.json().data.validOn).toBe('2026-01-01');
    expect(in2026.json().data.items).toEqual([
      { code: '5102', description: 'Venda de mercadoria adquirida SINTETICO', validFrom: '2000-01-01', validTo: null, sourceVersion: VERSION },
    ]);
    const in2020 = await get(app, `/api/lookups/fiscal-codes?type=cfop&q=${encodeURIComponent('venda')}&on=2020-06-01`);
    expect(in2020.json().data.items.map((item: { code: string }) => item.code)).toEqual(['5102', '5405']);
    // Prefixo numérico de um dígito já lista (CFOP "5" = saídas); o mínimo de 2 vale para texto.
    const prefix = await get(app, '/api/lookups/fiscal-codes?type=cfop&q=5&on=2020-06-01');
    expect(prefix.statusCode).toBe(200);
    expect(prefix.json().data.items.map((item: { code: string }) => item.code)).toEqual(['5102', '5405']);
    const lc116 = await get(app, '/api/lookups/fiscal-codes?type=lc116&q=01.0&on=2026-12-10');
    expect(lc116.json().data.items.map((item: { code: string }) => item.code)).toEqual(['0107']);
    expect((await get(app, '/api/lookups/fiscal-codes?type=cfop&q=v&on=2026-12-10')).json()).toMatchObject({ error: { code: 'FISCAL_CODE_QUERY_TOO_SHORT' } });
  });

  it('tipo desconhecido segue 400 FISCAL_CODE_TYPE_INVALID e a mensagem lista os tipos aceitos', async () => {
    const { app } = await buildFixture();
    const response = await get(app, '/api/lookups/fiscal-codes?type=xyz&q=arroz&on=2026-12-10');
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: 'FISCAL_CODE_TYPE_INVALID' } });
    for (const type of FISCAL_CODE_TYPES) expect(response.json().error.message).toContain(type);
  });

  it('o serviço informa se a tabela de um tipo novo já foi carregada', async () => {
    const service = new FiscalReferenceService({ repository: new InMemoryFiscalReferenceRepository(rows) });
    expect(await service.hasTable({ tenantId: TENANT }, 'cfop')).toBe(true);
    expect(await service.hasTable({ tenantId: TENANT }, 'nbs')).toBe(false);
  });
});
