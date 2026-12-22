import { createHash } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { InMemoryDefinitionsRepository } from '../api/src/reports/builder/in-memory-definitions.repository.js';
import { definitionExportResolver } from '../api/src/reports/builder/definition-export.js';
import { DATASET_WORKSPACE_MODULE } from '../api/src/plugins/reports-builder.js';
import { InMemoryReportExportBackend } from '../api/src/reports/export/in-memory-export.repository.js';
import { reportScopeOf } from '../api/src/reports/engine/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { ReportReadExecutor } from '../api/src/reports/engine/index.js';
import type { ReportExportStorage } from '../api/src/reports/export/export.service.js';
import type { AccessTestMember } from './helpers/access-members.js';

/*
 * JUNCAO-W4 (F6-D2 J13 × F6-D1): o relatório PERSONALIZADO como fonte da exportação, ligado no app (`app.ts`) pelo mesmo
 * repositório de definições do construtor. Prova pela rota HTTP do app de teste (repositórios em memória, transação de
 * leitura de teste) e pelo resolvedor direto (versão escolhida). Dados SINTETICOS.
 */
const NOW = new Date('2026-12-21T15:00:00.000Z');
const DEF = '/api/reports/definitions';
const DEZEMBRO = 'preset=personalizado&from=2026-12-01&to=2026-12-31';
const TITULOS = { dataset: 'titulos_financeiros', measures: ['valor_parcelas'], period: { preset: 'mes_atual' } };

class MemoriaArmazenamento implements ReportExportStorage {
  readonly objects = new Map<string, Uint8Array>();
  async putObject(input: { key: string; body: Uint8Array }) { this.objects.set(input.key, input.body); }
  async deleteObject(key: string) { this.objects.delete(key); }
  async createSignedDownloadUrl(input: { key: string }) { return `https://armazenamento.sintetico.test/${input.key}`; }
}

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return { profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
}

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function montar() {
  const definitions = new InMemoryDefinitionsRepository();
  const backend = new InMemoryReportExportBackend();
  const storage = new MemoriaArmazenamento();
  const sqls: string[] = [];
  let transactions = 0;
  const tx = {
    execute: async (statement: unknown) => {
      sqls.push(JSON.stringify(statement).slice(0, 200));
      return { rows: [{ valor_parcelas: '123456', linhas: '1' }] };
    },
  } as unknown as DatabaseTransaction;
  const executor: ReportReadExecutor = { run: async (_input, work) => { transactions += 1; return work({ tx, dataAsOf: new Date('2026-12-21T14:59:59.000Z') }); } };
  const members = accessTestMemberData();
  const context = await buildTestApp({}, {
    ...members,
    reportsBuilder: { definitions, now: () => NOW, moduleEnabled: async () => true },
    reportsExports: { backend, storage, executor, now: () => NOW, timeZoneOf: async () => 'America/Sao_Paulo', moduleEnabled: async () => true },
  });
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => preset((request.actor?.id ?? '') as AccessTestMember));
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { app: context.app, send, definitions, backend, storage, sqls, transactions: () => transactions };
}

describe('JUNCAO-W4: exportar relatório personalizado (D1 → D2)', () => {
  it('o app registra a rota de exportação do personalizado e as rotas do construtor', async () => {
    const { app } = await montar();
    expect(app.hasRoute({ method: 'GET', url: `${DEF}/:id/export` })).toBe(true);
    expect(app.hasRoute({ method: 'POST', url: DEF })).toBe(true);
    expect(app.hasRoute({ method: 'GET', url: '/api/reports/indicators/operational-summary' })).toBe(true);
  });

  it('dono exporta a própria definição na hora: arquivo com SHA-256, uma transação de leitura, pedido gravado como personalizado da versão 1', async () => {
    const { send, backend, storage, sqls, transactions } = await montar();
    const criada = await send('dono-1', 'POST', DEF, { name: 'Parcelas SINTETICO', definition: TITULOS });
    expect(criada.statusCode).toBe(201);
    const id = (criada.json() as { data: { definition: { id: string } } }).data.definition.id;

    const response = await send('dono-1', 'GET', `${DEF}/${id}/export?format=csv&${DEZEMBRO}`);
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toMatch(/^text\/csv/u);
    const sha = createHash('sha256').update(response.rawPayload).digest('hex');
    expect(response.headers['x-dz23-export-sha256']).toBe(sha);
    expect(response.body).toContain('Parcelas SINTETICO');
    expect(transactions()).toBe(1);
    expect(sqls.length).toBeGreaterThan(0);

    const rows = await backend.transaction({ tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY }, (handle) =>
      backend.repository.list(handle, { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY }, { limit: 10 }));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sourceKind: 'personalizado', reportKey: null, definitionId: id, definitionVersion: 1, status: 'pronto', sha256: sha });
    expect([...storage.objects.keys()][0]).toMatch(new RegExp(`^tenants/${ACCESS_TEST_TENANT}/companies/${ACCESS_TEST_COMPANY}/reports/exports/`, 'u'));
  });

  it('privada de outra pessoa, arquivada ou inexistente → o mesmo 404 REPORT_NOT_FOUND, sem abrir transação de leitura', async () => {
    const { send, transactions } = await montar();
    const criada = await send('dono-1', 'POST', DEF, { name: 'Privada SINTETICO', definition: TITULOS });
    const id = (criada.json() as { data: { definition: { id: string } } }).data.definition.id;

    const alheia = await send('financeiro-1', 'GET', `${DEF}/${id}/export?format=csv&${DEZEMBRO}`);
    expect(alheia.statusCode).toBe(404);
    expect(errorCode(alheia.body)).toBe('REPORT_NOT_FOUND');

    const inexistente = await send('dono-1', 'GET', `${DEF}/00000000-0000-4000-8000-000000000009/export?format=csv&${DEZEMBRO}`);
    expect(inexistente.statusCode).toBe(404);
    expect(errorCode(inexistente.body)).toBe('REPORT_NOT_FOUND');

    expect((await send('dono-1', 'DELETE', `${DEF}/${id}`)).statusCode).toBe(200);
    const arquivada = await send('dono-1', 'GET', `${DEF}/${id}/export?format=csv&${DEZEMBRO}`);
    expect(arquivada.statusCode).toBe(404);
    expect(errorCode(arquivada.body)).toBe('REPORT_NOT_FOUND');
    expect(transactions()).toBe(0);
  });

  it('pedido em segundo plano aponta a versão escolhida (v1 depois da edição) e recusa versão inexistente com 404', async () => {
    const { send } = await montar();
    const criada = await send('dono-1', 'POST', DEF, { name: 'Versionada SINTETICO', definition: TITULOS });
    const id = (criada.json() as { data: { definition: { id: string } } }).data.definition.id;
    const editada = await send('dono-1', 'PATCH', `${DEF}/${id}`, { expectedVersion: 1, name: 'Versionada SINTETICO 2' });
    expect(editada.statusCode).toBe(200);

    const v1 = await send('dono-1', 'POST', '/api/reports/exports', {
      source: { kind: 'personalizado', definitionId: id, definitionVersion: 1 }, format: 'xlsx', filters: { preset: 'personalizado', from: '2026-12-01', to: '2026-12-31' },
    });
    expect(v1.statusCode).toBe(202);
    expect((v1.json() as { data: { export: { definitionVersion: number; sourceKind: string } } }).data.export).toMatchObject({ definitionVersion: 1, sourceKind: 'personalizado' });

    const atual = await send('dono-1', 'POST', '/api/reports/exports', { source: { kind: 'personalizado', definitionId: id }, format: 'csv' });
    expect((atual.json() as { data: { export: { definitionVersion: number } } }).data.export.definitionVersion).toBe(2);

    const v9 = await send('dono-1', 'POST', '/api/reports/exports', { source: { kind: 'personalizado', definitionId: id, definitionVersion: 9 }, format: 'csv' });
    expect(v9.statusCode).toBe(404);
    expect(errorCode(v9.body)).toBe('REPORT_NOT_FOUND');
  });

  it('o resolvedor devolve o relatório do conjunto (chave personalizado, módulo da empresa, acesso do conjunto) e null fora do formato', async () => {
    const repository = new InMemoryDefinitionsRepository();
    const resolve = definitionExportResolver({ repository, workspaceModuleOf: (dataset) => DATASET_WORKSPACE_MODULE[dataset.module] });
    const scope = reportScopeOf({ tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, actorId: 'dono-1', access: preset('dono-1'), memberBusinessUnitIds: [], timeZone: 'America/Sao_Paulo', now: NOW });
    expect(await resolve(scope, 'nao-e-uuid')).toBeNull();
    expect(await resolve(scope, '00000000-0000-4000-8000-000000000001', 0)).toBeNull();
    const created = await repository.transaction(scope, (handle) => repository.createDefinition(handle, scope, {
      id: '00000000-0000-4000-8000-0000000000aa', ownerId: 'dono-1', name: 'Direta SINTETICO', description: null, datasetKey: 'titulos_financeiros',
      definition: { ...TITULOS, dimensions: [], filters: [], sort: [], comparison: 'nenhuma' }, idempotencyKey: null, requestFingerprint: null, actorId: 'dono-1', at: NOW,
    }));
    expect(created.kind).toBe('created');
    const resolved = await resolve(scope, '00000000-0000-4000-8000-0000000000AA');
    expect(resolved?.definitionVersion).toBe(1);
    expect(resolved?.report).toMatchObject({ key: 'personalizado', title: 'Direta SINTETICO', module: 'finance' });
    expect(resolved?.report.access('leitura-1', EMPTY_ACCESS).allowed).toBe(false);
    expect(resolved?.report.access('dono-1', preset('dono-1')).allowed).toBe(true);
  });
});
