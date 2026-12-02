import { readFileSync } from 'node:fs';

import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { importsRouteAccess } from '../api/src/access-control/route-inventory/f2-importacoes.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { inMemoryImportBackend } from '../api/src/imports/index.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerImportsRoutes } from '../api/src/plugins/imports.js';
import { registerLegacyMigrationReportRoutes } from '../api/src/plugins/legacy-migration-report.js';
import { inMemoryLegacyMigrationReportReader } from '../api/src/legacy-migration-report/legacy-migration-report.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditSink } from '../api/src/audit-trail/index.js';
import '../api/src/plugins/auth.js';

/*
 * F2-E1: API da importação (sem banco). Perfis: dono (tudo); vendedor e comprador (sem
 * data_imports) 403; "importador de clientes" (data_imports + criar clientes) importa clientes mas
 * não produtos (403 no recurso de destino); perfil vazio 403 em toda rota do fragmento, antes do
 * corpo. Arquivo vai em multipart (file, target, source?), com limite de 10 MB.
 */
const tenant = 'tenant-e1';
const companyA = 'company-a';
const scopeA = { tenantId: tenant, companyId: companyA };
const config = ConfigService.fromEnv(validEnv());
const fixture = (name: string) => readFileSync(new URL(`./fixtures/imports/${name}`, import.meta.url));

const actors: Record<string, { id: string; companyRole: string; tenantRole: string; preset: PresetProfileKey | 'vazio' | 'importador' }> = {
  dono: { id: 'user-dono', companyRole: 'company_owner', tenantRole: 'tenant_owner', preset: 'dono' },
  vendedor: { id: 'user-lucas', companyRole: 'operator', tenantRole: 'operator', preset: 'vendedor' },
  comprador: { id: 'user-comprador', companyRole: 'operator', tenantRole: 'operator', preset: 'comprador' },
  importador: { id: 'user-importador', companyRole: 'operator', tenantRole: 'operator', preset: 'importador' },
  vazio: { id: 'user-vazio', companyRole: 'operator', tenantRole: 'operator', preset: 'vazio' },
};

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

async function buildFixture(options: { audit?: AuditSink } = {}) {
  const access = new InMemoryAccessRepository();
  const presets = access.seedPresets(scopeA);
  const empty = access.addProfile(scopeA, { name: 'Sem nada', grants: [] });
  const importer = access.addProfile(scopeA, {
    name: 'Importador de clientes',
    grants: [
      { resource: 'data_imports', actions: ['view', 'create', 'delete'] },
      { resource: 'customers', actions: ['view', 'create', 'delete'] },
    ],
  });
  for (const actor of Object.values(actors)) {
    const profile = actor.preset === 'vazio' ? empty : actor.preset === 'importador' ? importer : presets[actor.preset];
    access.addMember(scopeA, { userId: actor.id, companyRole: actor.companyRole, tenantRole: actor.tenantRole, accessProfileId: profile });
  }
  const parties = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  const backend = inMemoryImportBackend({ parties, catalog });
  const auditStore = new InMemoryAuditTrailStore();

  const app = Fastify();
  apps.push(app);
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('authContext', undefined);
  app.decorate('access', new AccessService(access));
  app.decorate('config', config);
  app.addHook('onRequest', async (request) => {
    const name = request.headers['x-test-actor'];
    const actor = typeof name === 'string' ? actors[name] : undefined;
    if (!actor) return;
    request.authenticated = true;
    request.actor = { id: actor.id, role: actor.companyRole === 'company_owner' ? 'tenant_owner' : 'operator', tenantId: tenant, companyId: companyA, companyIds: [companyA] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: actor.id,
      tenantId: tenant,
      companyId: companyA,
      tenantMembership: { tenantId: tenant, actorId: actor.id, role: actor.tenantRole, status: 'active' },
      companyMembership: { tenantId: tenant, companyId: companyA, actorId: actor.id, role: actor.companyRole, status: 'active' },
      tenantRole: actor.tenantRole,
      companyRole: actor.companyRole,
      status: 'active',
      allowedCompanyIds: [companyA],
      allowedBusinessUnitIds: [],
      roles: [actor.tenantRole, actor.companyRole],
    } as unknown as FastifyRequest['membershipContext'];
  });
  await registerErrorHandlerPlugin(app);
  await registerImportsRoutes(app, { backend, audit: options.audit ?? new AuditTrailService({ repository: auditStore, nodeEnv: 'test' }) });
  // F2-FIX16: o relatório do corte do legado mora no mesmo fragmento de acesso (f2-importacoes).
  await registerLegacyMigrationReportRoutes(app, { reader: inMemoryLegacyMigrationReportReader() });
  await app.ready();
  return { app, parties, catalog, backend, auditStore };
}

type Body = { data: any; error: { code: string; message: string; details?: any } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

const BOUNDARY = '----dz23-e1-limite';

function multipart(fields: Record<string, string>, file?: { name: string; content: Buffer; type?: string }): Buffer {
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  if (file) {
    parts.push(Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type ?? 'application/octet-stream'}\r\n\r\n`));
    parts.push(file.content, Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${BOUNDARY}--\r\n`));
  return Buffer.concat(parts);
}

async function upload(app: FastifyInstance, actor: string | null, target: string, file: { name: string; content: Buffer }, extra: Record<string, string> = {}) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/imports',
    headers: { ...(actor ? { 'x-test-actor': actor } : {}), 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
    payload: multipart({ target, ...extra }, file),
  });
  return { status: response.statusCode, body: (response.body ? response.json() : {}) as Body };
}

async function call(app: FastifyInstance, actor: string | null, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) {
  const response = await app.inject({ method, url, headers: actor ? { 'x-test-actor': actor } : {}, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
  const isJson = (response.headers['content-type'] ?? '').toString().includes('json');
  return { status: response.statusCode, headers: response.headers, text: response.body, body: (isJson && response.body ? response.json() : {}) as Body };
}

describe('F2-E1: enviar a planilha e ver a prévia', () => {
  it('dono envia CSV (multipart) → 201 com lote, fonte detectada, colunas, contagens e amostra de erros', async () => {
    const { app, auditStore } = await buildFixture();
    const response = await upload(app, 'dono', 'clientes', { name: 'clientes.csv', content: fixture('windows-1252.csv') });
    expect(response.status).toBe(201);
    expect(response.body.data).toMatchObject({ detectedSource: 'planilha', counts: { total: 5, valid: 3, invalid: 1, duplicates: 1 } });
    expect(response.body.data.batchId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(response.body.data.sampleErrors[0]).toContain('Linha 4, coluna CPF: CPF inválido');
    const events = auditStore.rows;
    expect(events.map((event) => event.action)).toContain('import.preview');

    const batch = await call(app, 'dono', 'GET', `/api/imports/${response.body.data.batchId}`);
    expect(batch.status).toBe(200);
    expect(batch.body.data).toMatchObject({ id: response.body.data.batchId, target: 'clientes', status: 'previa', fileName: 'clientes.csv', counts: { total: 5 } });
    expect(batch.body.data.fileSha256).toMatch(/^[0-9a-f]{64}$/u);

    const rows = await call(app, 'dono', 'GET', `/api/imports/${response.body.data.batchId}/rows?status=invalida&page=1`);
    expect(rows.status).toBe(200);
    expect(rows.body.data).toMatchObject({ total: 1, page: 1 });
    expect(rows.body.data.items[0]).toMatchObject({ rowNumber: 4, status: 'invalida' });
  });

  it('XLSX do modelo; fonte informada por quem envia vale; arquivo acima de 10 MB → 413 IMPORT_FILE_TOO_LARGE', async () => {
    const { app } = await buildFixture();
    const xlsx = await upload(app, 'dono', 'produtos', { name: 'produtos.xlsx', content: fixture('produtos-dz23.xlsx') }, { source: 'planilha' });
    expect(xlsx.status).toBe(201);
    expect(xlsx.body.data).toMatchObject({ detectedSource: 'planilha', counts: { valid: 2, invalid: 1 } });
    const bomb = await upload(app, 'dono', 'produtos', { name: 'bomba.xlsx', content: fixture('bomba.xlsx') });
    expect(bomb.status).toBe(413);
    expect(bomb.body.error?.code).toBe('IMPORT_FILE_TOO_LARGE');
    const big = await upload(app, 'dono', 'produtos', { name: 'grande.csv', content: Buffer.alloc(10 * 1024 * 1024 + 10, 0x61) });
    expect(big.status).toBe(413);
    expect(big.body.error?.code).toBe('IMPORT_FILE_TOO_LARGE');
  });

  it('pedido sem arquivo, destino inválido ou corpo que não é multipart → 400 com a próxima ação', async () => {
    const { app } = await buildFixture();
    const noFile = await app.inject({
      method: 'POST', url: '/api/imports',
      headers: { 'x-test-actor': 'dono', 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
      payload: multipart({ target: 'clientes' }),
    });
    expect(noFile.statusCode).toBe(400);
    expect(noFile.json().error.code).toBe('IMPORT_FILE_REQUIRED');
    const badTarget = await upload(app, 'dono', 'pedidos', { name: 'x.csv', content: Buffer.from('Nome\nA\n') });
    expect(badTarget.status).toBe(400);
    expect(badTarget.body.error?.code).toBe('VALIDATION_ERROR');
    const json = await call(app, 'dono', 'POST', '/api/imports', { target: 'clientes' });
    expect(json.status).toBe(400);
    expect(json.body.error?.code).toBe('IMPORT_MULTIPART_REQUIRED');
  });
});

describe('F2-E1: permissão (data_imports e o recurso de destino)', () => {
  it('vendedor e comprador (sem data_imports) recebem 403; importador de clientes não importa produtos', async () => {
    const { app } = await buildFixture();
    for (const actor of ['vendedor', 'comprador']) {
      const denied = await upload(app, actor, 'clientes', { name: 'c.csv', content: fixture('windows-1252.csv') });
      expect(denied.status, actor).toBe(403);
      expect(denied.body.error?.code).toBe('ACCESS_ACTION_DENIED');
    }
    const customers = await upload(app, 'importador', 'clientes', { name: 'c.csv', content: fixture('windows-1252.csv') });
    expect(customers.status).toBe(201);
    const products = await upload(app, 'importador', 'produtos', { name: 'p.xlsx', content: fixture('produtos-dz23.xlsx') });
    expect(products.status).toBe(403);
    expect(products.body.error?.message).toContain('produtos');
    const suppliers = await upload(app, 'importador', 'fornecedores', { name: 'c.csv', content: fixture('windows-1252.csv') });
    expect(suppliers.status).toBe(403);
  });

  it('perfil vazio: 403 em toda rota do fragmento, antes de ler o corpo; sem sessão 401', async () => {
    const { app } = await buildFixture();
    const created = await upload(app, 'dono', 'clientes', { name: 'c.csv', content: fixture('windows-1252.csv') });
    const id = created.body.data.batchId as string;
    const urls: Record<string, string> = {
      'POST /api/imports': '/api/imports',
      'GET /api/imports/:id': `/api/imports/${id}`,
      'GET /api/imports/:id/rows': `/api/imports/${id}/rows`,
      'GET /api/imports/:id/errors.csv': `/api/imports/${id}/errors.csv`,
      'PATCH /api/imports/:id/mapping': `/api/imports/${id}/mapping`,
      'POST /api/imports/:id/commit': `/api/imports/${id}/commit`,
      'DELETE /api/imports/:id': `/api/imports/${id}`,
      'GET /api/imports/templates/:file': '/api/imports/templates/clientes.csv',
      'GET /api/legacy-migration-report': '/api/legacy-migration-report',
    };
    expect(Object.keys(importsRouteAccess.routes).sort()).toEqual(Object.keys(urls).sort());
    for (const [route, url] of Object.entries(urls)) {
      const method = route.split(' ')[0] as 'GET' | 'POST' | 'PATCH' | 'DELETE';
      const response = await call(app, 'vazio', method, url, method === 'GET' || method === 'DELETE' ? undefined : { qualquer: 'coisa' });
      expect(response.status, route).toBe(403);
      expect(response.body.error?.code, route).toBe('ACCESS_ACTION_DENIED');
    }
    expect((await call(app, null, 'GET', `/api/imports/${id}`)).status).toBe(401);
  });

  it('quem só importa clientes não vê nem desfaz lote de produtos', async () => {
    const { app } = await buildFixture();
    const products = await upload(app, 'dono', 'produtos', { name: 'p.xlsx', content: fixture('produtos-dz23.xlsx') });
    const id = products.body.data.batchId as string;
    expect((await call(app, 'importador', 'GET', `/api/imports/${id}`)).status).toBe(403);
    expect((await call(app, 'importador', 'DELETE', `/api/imports/${id}`)).status).toBe(403);
    expect((await call(app, 'importador', 'POST', `/api/imports/${id}/commit`, { duplicateMode: 'pular', idempotencyKey: 'chave-e1-x01' })).status).toBe(403);
  });
});

describe('F2-E1: mapear, gravar, desfazer, erros e modelo', () => {
  it('fluxo completo: mapear → gravar (repetir não duplica) → CSV de erros → desfazer', async () => {
    const { app, parties, auditStore } = await buildFixture();
    const created = await upload(app, 'dono', 'clientes', { name: 'c.csv', content: fixture('windows-1252.csv') });
    const id = created.body.data.batchId as string;

    const badMap = await call(app, 'dono', 'PATCH', `/api/imports/${id}/mapping`, { columnMap: [{ column: 0, field: 'name' }, { column: 1, field: 'name' }] });
    expect(badMap.status).toBe(422);
    expect(badMap.body.error?.code).toBe('IMPORT_MAPPING_INVALID');
    const mapped = await call(app, 'dono', 'PATCH', `/api/imports/${id}/mapping`, { columnMap: [{ column: 0, field: 'name' }, { column: 1, field: 'document' }, { column: 2, field: null }, { column: 3, field: 'city' }] });
    expect(mapped.status).toBe(200);
    expect(mapped.body.data.counts).toEqual({ total: 5, valid: 3, invalid: 1, duplicates: 1 });

    const shortKey = await call(app, 'dono', 'POST', `/api/imports/${id}/commit`, { duplicateMode: 'pular', idempotencyKey: 'curta' });
    expect(shortKey.status).toBe(400);
    const commit = await call(app, 'dono', 'POST', `/api/imports/${id}/commit`, { duplicateMode: 'pular', idempotencyKey: 'chave-e1-api-0001' });
    expect(commit.status).toBe(200);
    expect(commit.body.data).toMatchObject({ status: 'concluida', created: 3, skipped: 1, replayed: false });
    const replay = await call(app, 'dono', 'POST', `/api/imports/${id}/commit`, { duplicateMode: 'pular', idempotencyKey: 'chave-e1-api-0001' });
    expect(replay.body.data).toMatchObject({ created: 3, replayed: true });
    expect((await parties.list(scopeA, { page: 1, pageSize: 50 })).total).toBe(3);

    const errors = await call(app, 'dono', 'GET', `/api/imports/${id}/errors.csv`);
    expect(errors.status).toBe(200);
    expect(String(errors.headers['content-type'])).toContain('text/csv');
    expect(String(errors.headers['content-disposition'])).toContain('attachment');
    expect(String(errors.headers['content-disposition'])).toContain('erros-importacao');
    expect(errors.text).toContain('Linha;Situação;Erros;Nome;CPF;E-mail;Cidade');

    const undo = await call(app, 'dono', 'DELETE', `/api/imports/${id}`);
    expect(undo.status).toBe(200);
    expect(undo.body.data).toMatchObject({ removed: 3, kept: 0, keptReasons: [] });
    expect((await parties.list(scopeA, { page: 1, pageSize: 50 })).total).toBe(0);
    const actions = auditStore.rows.map((event) => event.action);
    for (const action of ['import.preview', 'import.mapping', 'import.commit', 'import.undo']) expect(actions).toContain(action);
  });

  it('modelo DZ23 de cada destino em CSV; destino desconhecido 404', async () => {
    const { app } = await buildFixture();
    const template = await call(app, 'dono', 'GET', '/api/imports/templates/clientes.csv');
    expect(template.status).toBe(200);
    expect(String(template.headers['content-type'])).toContain('text/csv');
    expect(template.text.slice(1).split('\r\n')[0]).toMatch(/^Nome;Tipo de pessoa;CPF\/CNPJ;/u);
    const services = await call(app, 'dono', 'GET', '/api/imports/templates/servicos.csv');
    expect(services.text).toContain('Código do serviço (LC 116)');
    expect((await call(app, 'dono', 'GET', '/api/imports/templates/pedidos.csv')).status).toBe(404);
  });

  it('lote de outra empresa ou inexistente: 404; id malformado: 404', async () => {
    const { app } = await buildFixture();
    expect((await call(app, 'dono', 'GET', '/api/imports/00000000-0000-4000-8000-000000000001')).status).toBe(404);
    expect((await call(app, 'dono', 'GET', '/api/imports/nao-e-uuid')).status).toBe(404);
  });

  it('auditoria fora do ar: a prévia responde 503 e nada fica gravado', async () => {
    const failing: AuditSink = {
      record: async () => { throw new Error('trilha fora'); },
      recordInTransaction: async () => { throw new Error('trilha fora'); },
    } as unknown as AuditSink;
    const { app, backend } = await buildFixture({ audit: failing });
    const response = await upload(app, 'dono', 'clientes', { name: 'c.csv', content: fixture('windows-1252.csv') });
    expect(response.status).toBe(503);
    expect(response.body.error?.code).toBe('AUDIT_WRITE_FAILED');
    expect(backend.repository.snapshot().batches).toEqual([]);
  });
});
