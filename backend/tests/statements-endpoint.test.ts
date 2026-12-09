import { readFileSync } from 'node:fs';

import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { bankStatementsRouteAccess } from '../api/src/access-control/route-inventory/f3-extratos.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { InMemoryStatementsRepository } from '../api/src/banking/statements/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { registerBankingStatementPdfRoutes, registerBankingStatementsRoutes } from '../api/src/plugins/banking-statements.js';
import { InMemoryStatementPdfRepository } from '../api/src/banking/statements/statement-pdf.repository.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessScopes, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditSink } from '../api/src/audit-trail/index.js';
import '../api/src/plugins/auth.js';

/*
 * F3-D1: API do extrato (sem banco; o Postgres está em statements.integration.test.ts).
 *   POST /api/finance/bank-accounts/:id/statements   multipart (file, format?, csvMapping?) até 5 MB
 *   GET  /api/finance/bank-accounts/:id/statements   importações da conta
 *   GET  /api/finance/bank-transactions              lançamentos (conta, situação, período, texto)
 * Perfis: dono; financeiro (reconciliation ALL); contador (reconciliation só ver); vendedor (sem
 * reconciliation); perfil vazio; "financeiro só da conta B" (escopo de conta) — a conta A não
 * existe para ele (404) e não aparece na lista de lançamentos.
 */
const tenant = 'tenant-d1';
const companyA = 'company-a';
const scopeA = { tenantId: tenant, companyId: companyA };
const config = ConfigService.fromEnv(validEnv());
const ACCOUNT_A = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_B = '55555555-5555-4555-8555-555555555555';
const fixture = (name: string) => readFileSync(new URL(`./fixtures/ofx/${name}`, import.meta.url));

type ActorKey = 'dono' | 'financeiro' | 'contador' | 'vendedor' | 'vazio' | 'contaB';
const actors: Record<ActorKey, { id: string; companyRole: string; tenantRole: string; preset: PresetProfileKey | 'vazio' | 'contaB' }> = {
  dono: { id: 'user-dono', companyRole: 'company_owner', tenantRole: 'tenant_owner', preset: 'dono' },
  financeiro: { id: 'user-fin', companyRole: 'operator', tenantRole: 'operator', preset: 'financeiro' },
  contador: { id: 'user-contador', companyRole: 'operator', tenantRole: 'operator', preset: 'contador' },
  vendedor: { id: 'user-vendedor', companyRole: 'operator', tenantRole: 'operator', preset: 'vendedor' },
  vazio: { id: 'user-vazio', companyRole: 'operator', tenantRole: 'operator', preset: 'vazio' },
  contaB: { id: 'user-conta-b', companyRole: 'operator', tenantRole: 'operator', preset: 'contaB' },
};

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

async function buildFixture(options: { audit?: AuditSink } = {}) {
  const access = new InMemoryAccessRepository();
  const presets = access.seedPresets(scopeA);
  const empty = access.addProfile(scopeA, { name: 'Sem nada', grants: [] });
  const onlyB: AccessScopes = { bankAccountIds: [ACCOUNT_B], costCenterIds: 'all' };
  const accountB = access.addProfile(scopeA, { name: 'Financeiro da conta B', grants: [{ resource: 'reconciliation', actions: ['view', 'create', 'edit'], ownOnly: false }], scopes: onlyB });
  for (const actor of Object.values(actors)) {
    const profile = actor.preset === 'vazio' ? empty : actor.preset === 'contaB' ? accountB : presets[actor.preset];
    access.addMember(scopeA, { userId: actor.id, companyRole: actor.companyRole, tenantRole: actor.tenantRole, accessProfileId: profile });
  }
  const repository = new InMemoryStatementsRepository({
    accounts: [
      { scope: scopeA, id: ACCOUNT_A, bankCode: '001', branch: '1234-5', accountNumber: '98765-4', active: true },
      { scope: scopeA, id: ACCOUNT_B, bankCode: '237', branch: '0001', accountNumber: '55555-0', active: true },
    ],
  });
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
    const actor = typeof name === 'string' ? actors[name as ActorKey] : undefined;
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
  const routes: string[] = [];
  app.addHook('onRoute', (route) => {
    for (const method of [route.method].flat()) if (method !== 'HEAD') routes.push(`${method} ${route.url}`);
  });
  await registerErrorHandlerPlugin(app);
  await registerBankingStatementsRoutes(app, { repository, audit: options.audit ?? new AuditTrailService({ repository: auditStore, nodeEnv: 'test' }) });
  // F3-PDF: as rotas do PDF moram no mesmo plugin e no mesmo fragmento f3-extratos.
  await registerBankingStatementPdfRoutes(app, { repository, pdfRepository: new InMemoryStatementPdfRepository(repository) });
  await app.ready();
  return { app, repository, auditStore, routes };
}

type Body = { data: any; error: { code: string; message: string; details?: any } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

const BOUNDARY = '----dz23-d1-limite';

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

async function upload(app: FastifyInstance, actor: ActorKey | null, accountId: string, file?: { name: string; content: Buffer; type?: string }, fields: Record<string, string> = {}) {
  const response = await app.inject({
    method: 'POST',
    url: `/api/finance/bank-accounts/${accountId}/statements`,
    headers: { ...(actor ? { 'x-test-actor': actor } : {}), 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
    payload: multipart(fields, file),
  });
  return { status: response.statusCode, body: (response.body ? response.json() : {}) as Body };
}

async function get(app: FastifyInstance, actor: ActorKey | null, url: string) {
  const response = await app.inject({ method: 'GET', url, headers: actor ? { 'x-test-actor': actor } : {} });
  return { status: response.statusCode, body: (response.body ? response.json() : {}) as Body };
}

const csvMapping = JSON.stringify({ dateColumn: 'Data', dateFormat: 'DD/MM/AAAA', descriptionColumn: 'Histórico', debitColumn: 'Débito', creditColumn: 'Crédito', decimal: ',' });
const csvContent = Buffer.from('Data;Histórico;Débito;Crédito\n01/12/2026;Tarifa;12,50;\n02/12/2026;PIX recebido;;1.500,00\n', 'utf8');

describe('F3-D1: importar extrato', () => {
  it('dono importa OFX → 201; o mesmo arquivo de novo → 200 reused, nada novo; auditoria uma vez', async () => {
    const { app, auditStore } = await buildFixture();
    const first = await upload(app, 'dono', ACCOUNT_A, { name: 'extrato.ofx', content: fixture('sgml-1x-cp1252.ofx') });
    expect(first.status).toBe(201);
    expect(first.body.data).toMatchObject({ totalLines: 3, newLines: 3, duplicateLines: 0, reused: false, accountMismatch: false });
    const again = await upload(app, 'dono', ACCOUNT_A, { name: 'extrato.ofx', content: fixture('sgml-1x-cp1252.ofx') });
    expect(again.status).toBe(200);
    expect(again.body.data).toMatchObject({ importId: first.body.data.importId, reused: true, newLines: 0, duplicateLines: 3 });
    expect(auditStore.rows.filter((event) => event.action === 'bank.statement_imported')).toHaveLength(1);

    const imports = await get(app, 'dono', `/api/finance/bank-accounts/${ACCOUNT_A}/statements`);
    expect(imports.status).toBe(200);
    expect(imports.body.data).toMatchObject({ total: 1, page: 1 });
    expect(imports.body.data.items[0]).toMatchObject({ id: first.body.data.importId, source: 'ofx', fileName: 'extrato.ofx', newLines: 3, statementBalanceCents: 1_026_544 });

    const lines = await get(app, 'dono', `/api/finance/bank-transactions?bankAccountId=${ACCOUNT_A}&status=pendente&from=2026-12-01&to=2026-12-31&q=tarifa`);
    expect(lines.status).toBe(200);
    expect(lines.body.data.total).toBe(1);
    expect(lines.body.data.items[0]).toMatchObject({ bankAccountId: ACCOUNT_A, amountCents: -123_456, status: 'pendente', fitid: 'D1-0001' });
  });

  it('formato pela extensão (.ofx/.csv) ou pelo campo format; CSV com mapeamento (débito e crédito separados) → 201', async () => {
    const { app } = await buildFixture();
    const csv = await upload(app, 'financeiro', ACCOUNT_A, { name: 'extrato.csv', content: csvContent }, { csvMapping });
    expect(csv.status).toBe(201);
    expect(csv.body.data).toMatchObject({ totalLines: 2, newLines: 2 });
    const named = await upload(app, 'financeiro', ACCOUNT_B, { name: 'download', content: fixture('xml-2x.ofx') }, { format: 'ofx' });
    expect(named.status).toBe(201);
    expect(named.body.data).toMatchObject({ newLines: 2, accountMismatch: false });
    const mismatch = await upload(app, 'financeiro', ACCOUNT_A, { name: 'outro.ofx', content: fixture('xml-2x.ofx') });
    expect(mismatch.status).toBe(201);
    expect(mismatch.body.data.accountMismatch).toBe(true);
  });

  it('PDF (pela extensão, pelo tipo ou pelo conteúdo) → 415 STATEMENT_PDF_NOT_SUPPORTED com a explicação', async () => {
    const { app } = await buildFixture();
    for (const file of [
      { name: 'extrato.pdf', content: Buffer.from('qualquer coisa') },
      { name: 'extrato', content: Buffer.from('x'), type: 'application/pdf' },
      { name: 'extrato.ofx', content: Buffer.from('%PDF-1.4\n') },
    ]) {
      const response = await upload(app, 'dono', ACCOUNT_A, file);
      expect(response.status, file.name).toBe(415);
      expect(response.body.error?.code).toBe('STATEMENT_PDF_NOT_SUPPORTED');
      // F3-PDF (reescrito, Plano §18.8): o PDF não entra por esta rota (415, mesmo código), mas a mensagem agora aponta a
      // importação de PDF com conferência (POST .../statements/pdf), em vez de "chega com a leitura de documentos".
      expect(response.body.error?.message).toBe('Extrato em PDF passa por conferência antes de entrar: use "Importar PDF" (as linhas lidas só entram no extrato depois que você conferir) ou envie o arquivo OFX.');
    }
  });

  it('sem arquivo → 422; formato desconhecido → 415; CSV sem mapeamento → 422; mapeamento que não é JSON → 400; corpo que não é multipart → 400', async () => {
    const { app } = await buildFixture();
    expect((await upload(app, 'dono', ACCOUNT_A)).body.error?.code).toBe('STATEMENT_FILE_REQUIRED');
    const unknown = await upload(app, 'dono', ACCOUNT_A, { name: 'extrato.txt', content: Buffer.from('oi') });
    expect(unknown.status).toBe(415);
    expect(unknown.body.error?.code).toBe('STATEMENT_FORMAT_UNKNOWN');
    const noMapping = await upload(app, 'dono', ACCOUNT_A, { name: 'extrato.csv', content: csvContent });
    expect(noMapping.status).toBe(422);
    expect(noMapping.body.error?.code).toBe('STATEMENT_CSV_MAPPING_REQUIRED');
    const badMapping = await upload(app, 'dono', ACCOUNT_A, { name: 'extrato.csv', content: csvContent }, { csvMapping: '{nao json' });
    expect(badMapping.status).toBe(400);
    expect(badMapping.body.error?.code).toBe('VALIDATION_ERROR');
    const unknownField = await upload(app, 'dono', ACCOUNT_A, { name: 'extrato.csv', content: csvContent }, { outro: 'x' });
    expect(unknownField.status).toBe(400);
    expect(unknownField.body.error?.code).toBe('STATEMENT_MULTIPART_REQUIRED');
    const json = await app.inject({ method: 'POST', url: `/api/finance/bank-accounts/${ACCOUNT_A}/statements`, headers: { 'x-test-actor': 'dono' }, payload: { file: 'x' } });
    expect(json.statusCode).toBe(400);
    expect(json.json().error.code).toBe('STATEMENT_MULTIPART_REQUIRED');
    const broken = await upload(app, 'dono', ACCOUNT_A, { name: 'x.ofx', content: Buffer.from('<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST><STMTTRN><TRNAMT>1</STMTTRN></BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>') });
    expect(broken.status).toBe(422);
    expect(broken.body.error?.code).toBe('OFX_INVALID');
    expect(broken.body.error?.details?.line).toBe(1);
  });

  it('arquivo acima de 5 MB → 413 STATEMENT_FILE_TOO_LARGE', async () => {
    const { app } = await buildFixture();
    const big = await upload(app, 'dono', ACCOUNT_A, { name: 'grande.ofx', content: Buffer.alloc(5 * 1024 * 1024 + 10, 0x61) });
    expect(big.status).toBe(413);
    expect(big.body.error?.code).toBe('STATEMENT_FILE_TOO_LARGE');
  });

  it('auditoria fora do ar → 503 AUDIT_WRITE_FAILED e nada gravado', async () => {
    const failing: AuditSink = { record: async () => { throw new Error('fora'); }, recordInTransaction: async () => { throw new Error('fora'); } };
    const { app, repository } = await buildFixture({ audit: failing });
    const response = await upload(app, 'dono', ACCOUNT_A, { name: 'extrato.ofx', content: fixture('sgml-1x-cp1252.ofx') });
    expect(response.status).toBe(503);
    expect(response.body.error?.code).toBe('AUDIT_WRITE_FAILED');
    const lines = await repository.transaction(scopeA, (tx) => repository.listTransactions(tx, scopeA, { bankAccountIds: 'all', page: 1, pageSize: 50 }));
    expect(lines.total).toBe(0);
  });
});

describe('F3-D1: permissão (reconciliation) e escopo de conta', () => {
  it('perfil vazio e vendedor → 403 em toda rota, antes do corpo; sem sessão → 401', async () => {
    const { app } = await buildFixture();
    for (const actor of ['vazio', 'vendedor'] as const) {
      const post = await app.inject({ method: 'POST', url: `/api/finance/bank-accounts/${ACCOUNT_A}/statements`, headers: { 'x-test-actor': actor, 'content-type': 'application/json' }, payload: '{corpo quebrado' });
      expect(post.statusCode, actor).toBe(403);
      expect(post.json().error.code).toBe('ACCESS_ACTION_DENIED');
      expect((await get(app, actor, `/api/finance/bank-accounts/${ACCOUNT_A}/statements`)).status, actor).toBe(403);
      expect((await get(app, actor, '/api/finance/bank-transactions?status=qualquer')).status, actor).toBe(403);
    }
    expect((await get(app, null, '/api/finance/bank-transactions')).status).toBe(401);
  });

  it('contador (só ver) lê importações e lançamentos, mas não importa', async () => {
    const { app } = await buildFixture();
    await upload(app, 'dono', ACCOUNT_A, { name: 'extrato.ofx', content: fixture('sgml-1x-cp1252.ofx') });
    const denied = await upload(app, 'contador', ACCOUNT_A, { name: 'extrato.ofx', content: fixture('xml-2x.ofx') });
    expect(denied.status).toBe(403);
    expect((await get(app, 'contador', `/api/finance/bank-accounts/${ACCOUNT_A}/statements`)).body.data.total).toBe(1);
    expect((await get(app, 'contador', '/api/finance/bank-transactions')).body.data.total).toBe(3);
  });

  it('perfil sem a conta: 404 ao importar e ao listar a conta A; lançamentos só da conta B', async () => {
    const { app } = await buildFixture();
    await upload(app, 'dono', ACCOUNT_A, { name: 'a.ofx', content: fixture('sgml-1x-cp1252.ofx') });
    await upload(app, 'dono', ACCOUNT_B, { name: 'b.ofx', content: fixture('xml-2x.ofx') });
    const post = await upload(app, 'contaB', ACCOUNT_A, { name: 'a.ofx', content: fixture('sgml-1x-cp1252.ofx') });
    expect(post.status).toBe(404);
    expect(post.body.error?.code).toBe('FINANCE_BANK_ACCOUNT_NOT_FOUND');
    expect((await get(app, 'contaB', `/api/finance/bank-accounts/${ACCOUNT_A}/statements`)).status).toBe(404);
    expect((await get(app, 'contaB', `/api/finance/bank-transactions?bankAccountId=${ACCOUNT_A}`)).status).toBe(404);
    const own = await get(app, 'contaB', '/api/finance/bank-transactions');
    expect(own.status).toBe(200);
    expect(own.body.data.total).toBe(2);
    expect(own.body.data.items.every((item: { bankAccountId: string }) => item.bankAccountId === ACCOUNT_B)).toBe(true);
    expect((await upload(app, 'contaB', ACCOUNT_B, { name: 'b2.ofx', content: fixture('duplicadas-mesmo-dia.ofx') })).status).toBe(201);
  });

  it('conta inexistente ou id fora do formato → 404 (não 400 antes do perfil)', async () => {
    const { app } = await buildFixture();
    expect((await upload(app, 'dono', '99999999-9999-4999-8999-999999999999', { name: 'a.ofx', content: fixture('xml-2x.ofx') })).status).toBe(404);
    expect((await get(app, 'dono', '/api/finance/bank-accounts/nao-e-uuid/statements')).status).toBe(404);
    expect((await get(app, 'dono', '/api/finance/bank-transactions?bankAccountId=nao-e-uuid')).status).toBe(404);
  });

  it('filtros inválidos → 400; paginação', async () => {
    const { app } = await buildFixture();
    await upload(app, 'dono', ACCOUNT_A, { name: 'a.ofx', content: fixture('sgml-1x-cp1252.ofx') });
    expect((await get(app, 'dono', '/api/finance/bank-transactions?status=paga')).status).toBe(400);
    expect((await get(app, 'dono', '/api/finance/bank-transactions?from=01/12/2026')).status).toBe(400);
    expect((await get(app, 'dono', '/api/finance/bank-transactions?pageSize=500')).status).toBe(400);
    const page = await get(app, 'dono', '/api/finance/bank-transactions?page=2&pageSize=2');
    expect(page.body.data).toMatchObject({ total: 3, page: 2, pageSize: 2 });
    expect(page.body.data.items).toHaveLength(1);
  });

  it('toda rota do plugin tem decisão no fragmento f3-extratos e o fragmento não tem rota sobrando', async () => {
    const { routes } = await buildFixture();
    expect(bankStatementsRouteAccess.name).toBe('f3-extratos');
    expect([...routes].sort()).toEqual(Object.keys(bankStatementsRouteAccess.routes).sort());
    for (const decision of Object.values(bankStatementsRouteAccess.routes)) {
      expect(decision).toMatchObject({ kind: 'profile' });
    }
  });
});
