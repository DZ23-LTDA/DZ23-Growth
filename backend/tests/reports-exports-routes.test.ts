import { createHash } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';

import { decideAccess } from '../api/src/access-control/access-policy.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { reportsExportsRouteAccess } from '../api/src/access-control/route-inventory/f6-relatorios-exportacoes.js';
import { registerReportsExportsRoutes } from '../api/src/plugins/reports-exports.js';
import { buildReportResult, metricLookupOf, reportFiltersSchema } from '../api/src/reports/engine/index.js';
import { InMemoryReportExportBackend } from '../api/src/reports/export/in-memory-export.repository.js';
import {
  ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, errorCode, sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { MetricDefinition } from '../shared/src/report-metric.types.js';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { ReportsExportsPluginDependencies } from '../api/src/plugins/reports-exports.js';
import type { AnyLibraryReport, ReportReadExecutor } from '../api/src/reports/engine/index.js';
import type { ReportExportStorage } from '../api/src/reports/export/export.service.js';
import type { LibraryReport } from '../api/src/reports/types.js';
import type { AccessTestMember } from './helpers/access-members.js';

/*
 * F6-D2 (REQ-F6-014, REQ-F6-016, REQ-F6-017, REQ-F6-030, REQ-F6-037): rotas da exportação no app de teste, com o
 * repositório em memória, um armazenamento em memória e um relatório SINTETICO de vendas. Ordem: sessão (401) → empresa
 * da sessão (403) → RBAC → relatórios: ver (403 ANTES de ler consulta/corpo) → relatório/fonte (o mesmo 404) → consulta
 * → arquivo. Download: confere inquilino, empresa, dono do pedido e o acesso ao relatório de novo; depois 302 para a URL
 * assinada de 5 min.
 */
const NOW = new Date('2026-12-21T15:00:00.000Z');
const LIB = '/api/reports/library';
const EXPORTS = '/api/reports/exports';
const OUTRA_EMPRESA = { tenantId: ACCESS_TEST_TENANT, companyId: 'company-2' };

const CATALOGO: MetricDefinition[] = [{
  key: 'sintetico_valor', label: 'Valor SINTETICO', unit: 'centavos', basis: 'emissao', origin: { tables: ['tabela_sintetica'], columns: ['valor_cents'] },
  formula: 'Σ valor SINTETICO', refresh: 'tempo_real_na_consulta', limitations: ['Nenhuma conhecida.'], revealedBy: [{ resource: 'sales', action: 'view' }],
  estimate: false, domain: 'teste',
}];
const lookup = metricLookupOf(CATALOGO);
const filtros = reportFiltersSchema({});
let linhas = 3;
let executions = 0;

const RELATORIO: LibraryReport<z.infer<typeof filtros>, { id: string; cliente: string; valor: number }> = {
  key: 'sintetico_vendas', title: 'Vendas SINTETICO', module: 'crm',
  access: (actorId, access) => decideAccess(actorId, access, { resource: 'sales', action: 'view' }),
  filters: filtros,
  async run(ctx, f) {
    executions += 1;
    const todas = Array.from({ length: linhas }, (_, i) => ({ id: `l-${String(i).padStart(6, '0')}`, cliente: `Cliente SINTETICO ${i}`, valor: 100 }));
    const inicio = (f.page - 1) * f.pageSize;
    return buildReportResult(ctx, {
      reportKey: 'sintetico_vendas', title: 'Vendas SINTETICO', period: f.period,
      columns: [{ key: 'cliente', label: 'Cliente', kind: 'texto' }, { key: 'valor', label: 'Valor (R$)', kind: 'centavos', metricKey: 'sintetico_valor' }],
      rows: todas.slice(inicio, inicio + f.pageSize), page: { page: f.page, pageSize: f.pageSize, total: todas.length },
      totals: { valor: 100 * linhas }, reconciliation: [], metrics: ['sintetico_valor'], limitations: [],
    }, lookup);
  },
};

class MemoriaArmazenamento implements ReportExportStorage {
  readonly objects = new Map<string, Uint8Array>();
  readonly urls: Array<{ key: string; ttlSeconds: number; contentDisposition?: string }> = [];
  async putObject(input: { key: string; body: Uint8Array }) { this.objects.set(input.key, input.body); }
  async deleteObject(key: string) { this.objects.delete(key); }
  async createSignedDownloadUrl(input: { key: string; ttlSeconds: number; contentDisposition?: string }) {
    this.urls.push(input);
    return `https://armazenamento.sintetico.test/${input.key}`;
  }
}

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return { profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
}

type BuildOptions = NonNullable<Parameters<typeof buildTestApp>[1]>;
const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  linhas = 3;
  executions = 0;
  while (fixtures.length) await fixtures.pop()!.close();
});

async function montar(options: { timeZone?: string; storage?: ReportExportStorage | null; override?: (member: AccessTestMember) => EffectiveAccess | undefined; empty?: boolean } = {}) {
  const backend = new InMemoryReportExportBackend();
  const storage = new MemoriaArmazenamento();
  const executor: ReportReadExecutor = {
    async run(_input, work) {
      return work({ tx: { marcador: 'tx-SINTETICO' } as unknown as DatabaseTransaction, dataAsOf: new Date('2026-12-21T14:59:59.000Z') });
    },
  };
  const deps: ReportsExportsPluginDependencies = {
    reports: [RELATORIO] satisfies AnyLibraryReport[], backend, executor, now: () => NOW, timeZoneOf: async () => options.timeZone ?? 'America/Sao_Paulo',
    metricCatalog: CATALOGO, moduleEnabled: async () => true,
    ...(options.storage === null ? {} : { storage: options.storage ?? storage }),
  };
  const members = accessTestMemberData();
  const buildOptions: BuildOptions & { reportsExports?: ReportsExportsPluginDependencies } = { ...members, reportsExports: deps };
  const context = await buildTestApp({}, buildOptions);
  if (!context.app.hasRoute({ method: 'POST', url: EXPORTS })) await registerReportsExportsRoutes(context.app, deps);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const id = (request.actor?.id ?? '') as AccessTestMember;
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    return options.override?.(id) ?? preset(id);
  });
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: 'GET' | 'POST', url: string, payload?: unknown) => sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  const trilha = () => context.auditTrail.rows.filter((row) => row.action.startsWith('reports.export.'));
  return { app: context.app, send, backend, storage, trilha };
}

const DEZEMBRO = 'preset=personalizado&from=2026-12-01&to=2026-12-31';

describe('F6-D2: fragmento de acesso das exportações', () => {
  it('cobre as seis rotas (lista e pedido negam sem relatórios: ver; por id e por chave decidem pelo registro)', () => {
    expect(reportsExportsRouteAccess.name).toBe('f6-relatorios-exportacoes');
    expect(Object.keys(reportsExportsRouteAccess.routes).sort()).toEqual([
      `GET ${EXPORTS}`, `GET ${EXPORTS}/:id`, `GET ${EXPORTS}/:id/download`, 'GET /api/reports/definitions/:id/export', `GET ${LIB}/:key/export`, `POST ${EXPORTS}`,
    ].sort());
    expect(reportsExportsRouteAccess.routes[`POST ${EXPORTS}`]).toMatchObject({ kind: 'profile', probe: 'deny', checks: [['reports', 'view']] });
    expect(reportsExportsRouteAccess.routes[`GET ${EXPORTS}/:id/download`]).toMatchObject({ kind: 'profile', probe: 'record', checks: [['reports', 'view']] });
  });
});

describe('F6-D2: exportação na hora', () => {
  it('perfil sem relatórios: ver (vendedor, atendente) → 403 antes de ler a consulta (format=lixo não vira 400) e sem executar', async () => {
    const { send } = await montar();
    for (const member of ['vendedor-1', 'atendente-1'] as const) {
      const response = await send(member, 'GET', `${LIB}/sintetico_vendas/export?format=lixo&from=nada`);
      expect(response.statusCode).toBe(403);
      expect(errorCode(response.body)).toBe('ACCESS_ACTION_DENIED');
    }
    expect(executions).toBe(0);
  });

  it('companyId de outra empresa → 403 WORKSPACE_RECORD_COMPANY_DENIED em todas as rotas', async () => {
    const { send } = await montar();
    for (const url of [`${LIB}/sintetico_vendas/export?format=csv&companyId=company-2`, `${EXPORTS}?companyId=company-2`]) {
      const response = await send('dono-1', 'GET', url);
      expect(response.statusCode).toBe(403);
      expect(errorCode(response.body)).toBe('WORKSPACE_RECORD_COMPANY_DENIED');
    }
  });

  it('relatório desconhecido e sem acesso à fonte → o mesmo 404 REPORT_NOT_FOUND', async () => {
    const { send } = await montar();
    const desconhecido = await send('dono-1', 'GET', `${LIB}/nao_existe/export?format=csv`);
    const semFonte = await send('contador-1', 'GET', `${LIB}/sintetico_vendas/export?format=csv`);
    expect([desconhecido.statusCode, semFonte.statusCode]).toEqual([404, 404]);
    expect(JSON.parse(desconhecido.body).error).toEqual(JSON.parse(semFonte.body).error);
  });

  it('dono baixa o CSV na hora: 200, BOM, anexo com nome, id da exportação no cabeçalho e trilha com hash', async () => {
    const { send, trilha, storage } = await montar();
    const response = await send('dono-1', 'GET', `${LIB}/sintetico_vendas/export?format=csv&${DEZEMBRO}`);
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(String(response.headers['content-disposition'])).toContain('relatorio-sintetico_vendas-2026-12-01-a-2026-12-31.csv');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.rawPayload.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    const id = String(response.headers['x-dz23-export-id']);
    expect([...storage.objects.keys()]).toEqual([`tenants/${ACCESS_TEST_TENANT}/companies/${ACCESS_TEST_COMPANY}/reports/exports/${id}.csv`]);
    const eventos = trilha();
    expect(eventos.map((event) => event.action)).toEqual(['reports.export.created']);
    expect(eventos[0]).toMatchObject({ actorId: 'dono-1', recordId: id, companyId: ACCESS_TEST_COMPANY });
    expect(JSON.stringify(eventos)).not.toContain('Cliente SINTETICO');
  });

  it('PDF na hora (F6-E2): 200 application/pdf, nome .pdf, hash no cabeçalho igual ao do arquivo e objeto .pdf guardado', async () => {
    const { send, storage } = await montar();
    const response = await send('dono-1', 'GET', `${LIB}/sintetico_vendas/export?format=pdf&${DEZEMBRO}`);
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('application/pdf');
    expect(String(response.headers['content-disposition'])).toContain('relatorio-sintetico_vendas-2026-12-01-a-2026-12-31.pdf');
    expect(response.rawPayload.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(response.headers['x-dz23-export-sha256']).toBe(createHash('sha256').update(response.rawPayload).digest('hex'));
    expect([...storage.objects.keys()][0]).toMatch(/\.pdf$/u);
  });

  it('formato fora da lista → 400 REPORT_EXPORT_FORMAT_INVALID', async () => {
    const { send } = await montar();
    const response = await send('dono-1', 'GET', `${LIB}/sintetico_vendas/export?format=ods&${DEZEMBRO}`);
    expect(response.statusCode).toBe(400);
    expect(errorCode(response.body)).toBe('REPORT_EXPORT_FORMAT_INVALID');
  });

  it('5.001 linhas → 422 REPORT_EXPORT_TOO_LARGE_SYNC; POST /exports → 202 com o id; a mesma chave → o mesmo id', async () => {
    linhas = 5_001;
    const { send } = await montar();
    const sync = await send('dono-1', 'GET', `${LIB}/sintetico_vendas/export?format=csv&${DEZEMBRO}`);
    expect(sync.statusCode).toBe(422);
    expect(errorCode(sync.body)).toBe('REPORT_EXPORT_TOO_LARGE_SYNC');
    const body = { source: { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, format: 'csv', filters: { preset: 'personalizado', from: '2026-12-01', to: '2026-12-31' }, idempotencyKey: 'pedido-SINTETICO-000001' };
    const pedido = await send('dono-1', 'POST', EXPORTS, body);
    expect(pedido.statusCode).toBe(202);
    const criado = JSON.parse(pedido.body).data;
    expect(criado).toMatchObject({ replayed: false, export: { status: 'pendente', format: 'csv' } });
    const repetido = await send('dono-1', 'POST', EXPORTS, body);
    expect(repetido.statusCode).toBe(202);
    expect(JSON.parse(repetido.body).data).toMatchObject({ replayed: true, export: { id: criado.export.id } });
    const conflito = await send('dono-1', 'POST', EXPORTS, { ...body, format: 'xlsx' });
    expect(conflito.statusCode).toBe(409);
    expect(errorCode(conflito.body)).toBe('REPORT_IDEMPOTENCY_CONFLICT');
  });

  it('POST sem relatórios: ver → 403 antes de ler o corpo (corpo inválido não vira 400)', async () => {
    const { send } = await montar();
    const response = await send('vendedor-1', 'POST', EXPORTS, { lixo: true });
    expect(response.statusCode).toBe(403);
    expect(errorCode(response.body)).toBe('ACCESS_ACTION_DENIED');
  });

  it('sem armazenamento configurado (o do app de teste está desconectado) → 503 REPORT_EXPORT_STORAGE_UNAVAILABLE em português', async () => {
    const { send } = await montar({ storage: null });
    const response = await send('dono-1', 'GET', `${LIB}/sintetico_vendas/export?format=csv&${DEZEMBRO}`);
    expect(response.statusCode).toBe(503);
    expect(errorCode(response.body)).toBe('REPORT_EXPORT_STORAGE_UNAVAILABLE');
    expect(JSON.parse(response.body).error.message).toMatch(/armazenamento/u);
  });

  it('relatório personalizado sem o construtor ligado (junção da D1) → 404 REPORT_NOT_FOUND', async () => {
    const { send } = await montar();
    const response = await send('dono-1', 'GET', '/api/reports/definitions/00000000-0000-4000-8000-000000000001/export?format=csv');
    expect(response.statusCode).toBe(404);
    expect(errorCode(response.body)).toBe('REPORT_NOT_FOUND');
  });
});

describe('F6-D2: lista, detalhe e download conferido', () => {
  it('download: 302 para a URL assinada de 5 min, com trilha reports.export.downloaded; quem pediu vê na lista', async () => {
    const { send, storage, trilha } = await montar();
    const sync = await send('leitura-1', 'GET', `${LIB}/sintetico_vendas/export?format=csv&${DEZEMBRO}`);
    const id = String(sync.headers['x-dz23-export-id']);
    const lista = await send('leitura-1', 'GET', EXPORTS);
    expect(JSON.parse(lista.body).data.items.map((item: { id: string }) => item.id)).toEqual([id]);
    expect(JSON.parse(lista.body).data.items[0]).not.toHaveProperty('storageKey');
    const download = await send('leitura-1', 'GET', `${EXPORTS}/${id}/download`);
    expect(download.statusCode).toBe(302);
    expect(download.headers.location).toBe(`https://armazenamento.sintetico.test/tenants/${ACCESS_TEST_TENANT}/companies/${ACCESS_TEST_COMPANY}/reports/exports/${id}.csv`);
    expect(storage.urls.at(-1)).toMatchObject({ ttlSeconds: 300 });
    expect(trilha().map((event) => event.action)).toEqual(['reports.export.created', 'reports.export.downloaded']);
  });

  it('download com modo=link (JUNCAO-F6-W5): 200 com o MESMO link em JSON, o vencimento e a mesma trilha do 302, sem guardar em cache', async () => {
    const { send, storage, trilha } = await montar();
    const sync = await send('leitura-1', 'GET', `${LIB}/sintetico_vendas/export?format=csv&${DEZEMBRO}`);
    const id = String(sync.headers['x-dz23-export-id']);
    const redirect = await send('leitura-1', 'GET', `${EXPORTS}/${id}/download`);
    const link = await send('leitura-1', 'GET', `${EXPORTS}/${id}/download?modo=link`);
    expect(link.statusCode).toBe(200);
    expect(link.headers['cache-control']).toBe('no-store');
    expect(link.headers.location).toBeUndefined();
    expect(JSON.parse(link.body).data).toEqual({ url: redirect.headers.location, expiresInSeconds: 300, expiresAt: '2026-12-21T15:05:00.000Z' });
    expect(storage.urls[1]).toEqual(storage.urls[0]);
    const baixados = trilha().filter((event) => event.action === 'reports.export.downloaded');
    expect(baixados).toHaveLength(2);
    expect(baixados[1]).toMatchObject({ actorId: baixados[0]!.actorId, recordId: id, companyId: ACCESS_TEST_COMPANY });
    expect(baixados[1]!.after).toEqual(baixados[0]!.after);
    expect(JSON.stringify(baixados)).not.toContain('armazenamento.sintetico.test');
  });

  it('modo=link recusa exatamente como o 302: sem relatórios: ver, de outra pessoa, de outra empresa, acesso perdido, vencida e pendente', async () => {
    let perdeu = false;
    const { send, backend, storage, trilha } = await montar({
      override: (member) => {
        if (!perdeu || member !== 'leitura-1') return undefined;
        const base = preset('leitura-1');
        return { ...base, grants: base.grants.filter((grant) => grant.resource !== 'sales') };
      },
    });
    const sync = await send('leitura-1', 'GET', `${LIB}/sintetico_vendas/export?format=csv&${DEZEMBRO}`);
    const minha = String(sync.headers['x-dz23-export-id']);
    const empresa = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, requestedBy: 'dono-1', reportKey: 'sintetico_vendas' };
    const daOutra = backend.seed({ ...OUTRA_EMPRESA, requestedBy: 'dono-1', reportKey: 'sintetico_vendas', status: 'pronto' });
    const vencida = backend.seed({ ...empresa, status: 'pronto', expiresAt: '2026-12-20T00:00:00.000Z' });
    const pendente = backend.seed({ ...empresa, status: 'pendente' });
    perdeu = true;
    const casos = [
      ['vendedor-1', minha, 403, 'ACCESS_ACTION_DENIED'], ['financeiro-1', minha, 404, 'REPORT_EXPORT_NOT_FOUND'], ['dono-1', daOutra.id, 404, 'REPORT_EXPORT_NOT_FOUND'],
      ['leitura-1', minha, 403, 'ACCESS_ACTION_DENIED'], ['dono-1', vencida.id, 410, 'REPORT_EXPORT_EXPIRED'], ['dono-1', pendente.id, 409, 'REPORT_EXPORT_NOT_READY'],
    ] as const;
    for (const [actor, id, status, code] of casos) {
      const redirect = await send(actor, 'GET', `${EXPORTS}/${id}/download`);
      const link = await send(actor, 'GET', `${EXPORTS}/${id}/download?modo=link`);
      expect([link.statusCode, errorCode(link.body)], `${actor} ${code}`).toEqual([status, code]);
      expect(JSON.parse(link.body).error).toEqual(JSON.parse(redirect.body).error);
    }
    expect(storage.urls).toEqual([]);
    expect(trilha().filter((event) => event.action === 'reports.export.downloaded')).toEqual([]);
  });

  it('modo fora da lista → 400 REPORT_EXPORT_REQUEST_INVALID, sem link nem trilha (nunca cai calado no 302)', async () => {
    const { send, storage, trilha } = await montar();
    const sync = await send('leitura-1', 'GET', `${LIB}/sintetico_vendas/export?format=csv&${DEZEMBRO}`);
    const id = String(sync.headers['x-dz23-export-id']);
    for (const query of ['modo=outro', 'modo=', 'modo=link&modo=link']) {
      const response = await send('leitura-1', 'GET', `${EXPORTS}/${id}/download?${query}`);
      expect([response.statusCode, errorCode(response.body)], query).toEqual([400, 'REPORT_EXPORT_REQUEST_INVALID']);
    }
    expect((await send('vendedor-1', 'GET', `${EXPORTS}/${id}/download?modo=outro`)).statusCode).toBe(403);
    expect(storage.urls).toEqual([]);
    expect(trilha().map((event) => event.action)).toEqual(['reports.export.created']);
  });

  it('a lista informa o fuso da empresa (JUNCAO-F6-W5)', async () => {
    const { send } = await montar({ timeZone: 'America/Manaus' });
    expect(JSON.parse((await send('dono-1', 'GET', EXPORTS)).body).data).toEqual({ items: [], timeZone: 'America/Manaus', capabilities: { seeAll: true } });
  });

  it('outro usuário da mesma empresa não vê nem baixa a minha (404); o dono (autorizar) vê na lista e baixa', async () => {
    const { send } = await montar();
    const sync = await send('leitura-1', 'GET', `${LIB}/sintetico_vendas/export?format=csv&${DEZEMBRO}`);
    const id = String(sync.headers['x-dz23-export-id']);
    // O financeiro tem relatórios: ver (só os seus) e não vê vendas: a exportação do colega não existe para ele.
    for (const url of [`${EXPORTS}/${id}`, `${EXPORTS}/${id}/download`]) {
      const response = await send('financeiro-1', 'GET', url);
      expect(response.statusCode).toBe(404);
      expect(errorCode(response.body)).toBe('REPORT_EXPORT_NOT_FOUND');
    }
    expect(JSON.parse((await send('financeiro-1', 'GET', EXPORTS)).body).data.items).toEqual([]);
    expect(JSON.parse((await send('dono-1', 'GET', EXPORTS)).body).data.items.map((item: { id: string }) => item.id)).toEqual([id]);
    expect((await send('dono-1', 'GET', `${EXPORTS}/${id}/download`)).statusCode).toBe(302);
  });

  it('empresa B não lista, não lê nem baixa a exportação da A, nem por id nem pela chave do objeto (404)', async () => {
    const { send, backend } = await montar();
    const daOutra = backend.seed({ ...OUTRA_EMPRESA, requestedBy: 'dono-1', reportKey: 'sintetico_vendas', status: 'pronto' });
    expect(JSON.parse((await send('dono-1', 'GET', EXPORTS)).body).data.items).toEqual([]);
    for (const url of [`${EXPORTS}/${daOutra.id}`, `${EXPORTS}/${daOutra.id}/download`, `${EXPORTS}/${encodeURIComponent(daOutra.storageKey!)}/download`]) {
      const response = await send('dono-1', 'GET', url);
      expect(response.statusCode).toBe(404);
    }
  });

  it('download depois de perder o acesso ao relatório → 403', async () => {
    let perdeu = false;
    const { send } = await montar({
      override: (member) => {
        if (!perdeu || member !== 'leitura-1') return undefined;
        const base = preset('leitura-1');
        return { ...base, grants: base.grants.filter((grant) => grant.resource !== 'sales') };
      },
    });
    const sync = await send('leitura-1', 'GET', `${LIB}/sintetico_vendas/export?format=csv&${DEZEMBRO}`);
    perdeu = true;
    const response = await send('leitura-1', 'GET', `${EXPORTS}/${String(sync.headers['x-dz23-export-id'])}/download`);
    expect(response.statusCode).toBe(403);
  });

  it('exportação vencida → 410 REPORT_EXPORT_EXPIRED; id que não é UUID → 404', async () => {
    const { send, backend } = await montar();
    const vencida = backend.seed({ ...{ tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY }, requestedBy: 'dono-1', reportKey: 'sintetico_vendas', status: 'pronto', expiresAt: '2026-12-20T00:00:00.000Z' });
    const response = await send('dono-1', 'GET', `${EXPORTS}/${vencida.id}/download`);
    expect(response.statusCode).toBe(410);
    expect(errorCode(response.body)).toBe('REPORT_EXPORT_EXPIRED');
    expect((await send('dono-1', 'GET', `${EXPORTS}/nao-e-uuid`)).statusCode).toBe(404);
  });

  it('perfil vazio → 403 na lista e no detalhe (sem revelar se o id existe)', async () => {
    const { send } = await montar({ empty: true });
    expect((await send('dono-1', 'GET', EXPORTS)).statusCode).toBe(403);
    expect((await send('dono-1', 'GET', `${EXPORTS}/00000000-0000-4000-8000-000000000009`)).statusCode).toBe(403);
  });
});
