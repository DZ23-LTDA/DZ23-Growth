import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import {
  InMemoryStatementPdfRepository,
  InMemoryStatementsRepository,
  StatementImportService,
  StatementPdfService,
  statementPdfExpiryFinanceJob,
} from '../api/src/banking/statements/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { registerBankingStatementPdfRoutes, registerBankingStatementsRoutes } from '../api/src/plugins/banking-statements.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { layoutADoubtfulPdf, layoutAPdf, layoutBPdf, layoutCPdf, passwordPdf, scannedPdf } from './f3-pdf-fixtures.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessScopes, PresetProfileKey } from '../api/src/access-control/access.types.js';
import '../api/src/plugins/auth.js';

/*
 * F3-PDF: API do extrato em PDF com CONFERÊNCIA HUMANA (sem banco; o Postgres está em f3-pdf.integration.test.ts).
 *   POST /api/finance/bank-accounts/:id/statements/pdf                 multipart (file) → rascunho `extraido`
 *   GET  /api/finance/bank-accounts/:id/statements/pdf                 rascunhos da conta
 *   GET  /api/finance/bank-accounts/:id/statements/pdf/:batchId        rascunho com as linhas (motivos, totais, differenceCents)
 *   POST /api/finance/bank-accounts/:id/statements/pdf/:batchId/review  conferir → importa (pipeline do OFX) → conciliação
 *   POST /api/finance/bank-accounts/:id/statements/pdf/:batchId/discard descartar
 * O rascunho NÃO entra no extrato (lançamentos e importações) até a conferência. Linha duvidosa só entra com decisão
 * explícita. O mesmo PDF duas vezes não duplica (hash do arquivo + chave por conta/data/valor/descrição/ordem).
 */
const tenant = 'tenant-pdf';
const companyA = 'company-a';
const companyB = 'company-b';
const scopeA = { tenantId: tenant, companyId: companyA };
const scopeB = { tenantId: tenant, companyId: companyB };
const config = ConfigService.fromEnv(validEnv());
const ACCOUNT_A = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_A2 = '22222222-2222-4222-8222-222222222222';
const ACCOUNT_B = '55555555-5555-4555-8555-555555555555';
const ACCOUNT_OTHER_COMPANY = '66666666-6666-4666-8666-666666666666';

type ActorKey = 'dono' | 'financeiro' | 'contador' | 'vendedor' | 'contaB' | 'outraEmpresa';
const actors: Record<ActorKey, { id: string; companyRole: string; tenantRole: string; preset: PresetProfileKey | 'contaB'; companyId: string }> = {
  dono: { id: 'user-dono', companyRole: 'company_owner', tenantRole: 'tenant_owner', preset: 'dono', companyId: companyA },
  financeiro: { id: 'user-fin', companyRole: 'operator', tenantRole: 'operator', preset: 'financeiro', companyId: companyA },
  contador: { id: 'user-contador', companyRole: 'operator', tenantRole: 'operator', preset: 'contador', companyId: companyA },
  vendedor: { id: 'user-vendedor', companyRole: 'operator', tenantRole: 'operator', preset: 'vendedor', companyId: companyA },
  contaB: { id: 'user-conta-b', companyRole: 'operator', tenantRole: 'operator', preset: 'contaB', companyId: companyA },
  outraEmpresa: { id: 'user-outra', companyRole: 'company_owner', tenantRole: 'tenant_owner', preset: 'dono', companyId: companyB },
};

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

async function buildFixture() {
  const access = new InMemoryAccessRepository();
  const presetsA = access.seedPresets(scopeA);
  const presetsB = access.seedPresets(scopeB);
  const onlyB: AccessScopes = { bankAccountIds: [ACCOUNT_B], costCenterIds: 'all' };
  const accountB = access.addProfile(scopeA, { name: 'Financeiro da conta B', grants: [{ resource: 'reconciliation', actions: ['view', 'create', 'edit'], ownOnly: false }], scopes: onlyB });
  for (const actor of Object.values(actors)) {
    const scope = { tenantId: tenant, companyId: actor.companyId };
    const profile = actor.preset === 'contaB' ? accountB : (actor.companyId === companyA ? presetsA : presetsB)[actor.preset];
    access.addMember(scope, { userId: actor.id, companyRole: actor.companyRole, tenantRole: actor.tenantRole, accessProfileId: profile });
  }
  const statements = new InMemoryStatementsRepository({
    accounts: [
      { scope: scopeA, id: ACCOUNT_A, bankCode: '001', branch: '1234-5', accountNumber: '98765-4', active: true },
      { scope: scopeA, id: ACCOUNT_A2, bankCode: '260', branch: '0001', accountNumber: '1-0', active: true },
      { scope: scopeA, id: ACCOUNT_B, bankCode: '237', branch: '0001', accountNumber: '55555-0', active: true },
      { scope: scopeB, id: ACCOUNT_OTHER_COMPANY, bankCode: '001', branch: '1', accountNumber: '2', active: true },
    ],
  });
  const pdfs = new InMemoryStatementPdfRepository(statements);
  const auditStore = new InMemoryAuditTrailStore();
  const hookCalls: string[][] = [];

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
    const companyId = actor.companyId;
    request.authenticated = true;
    request.actor = { id: actor.id, role: actor.companyRole === 'company_owner' ? 'tenant_owner' : 'operator', tenantId: tenant, companyId, companyIds: [companyId] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: actor.id,
      tenantId: tenant,
      companyId,
      tenantMembership: { tenantId: tenant, actorId: actor.id, role: actor.tenantRole, status: 'active' },
      companyMembership: { tenantId: tenant, companyId, actorId: actor.id, role: actor.companyRole, status: 'active' },
      tenantRole: actor.tenantRole,
      companyRole: actor.companyRole,
      status: 'active',
      allowedCompanyIds: [companyId],
      allowedBusinessUnitIds: [],
      roles: [actor.tenantRole, actor.companyRole],
    } as unknown as FastifyRequest['membershipContext'];
  });
  const routes: string[] = [];
  app.addHook('onRoute', (route) => {
    for (const method of [route.method].flat()) if (method !== 'HEAD') routes.push(`${method} ${route.url}`);
  });
  await registerErrorHandlerPlugin(app);
  const audit = new AuditTrailService({ repository: auditStore, nodeEnv: 'test' });
  const onNewTransactions = async (_tx: unknown, _scope: unknown, ids: readonly string[]) => {
    hookCalls.push([...ids]);
  };
  await registerBankingStatementsRoutes(app, { repository: statements, audit, onNewTransactions });
  await registerBankingStatementPdfRoutes(app, { repository: statements, pdfRepository: pdfs, audit, onNewTransactions });
  await app.ready();
  return { app, statements, pdfs, auditStore, hookCalls, routes };
}

type Body = { data: any; error: { code: string; message: string; details?: any } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

const BOUNDARY = '----dz23-pdf-limite';

function multipart(file: { name: string; content: Buffer; type?: string }): Buffer {
  return Buffer.concat([
    Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type ?? 'application/pdf'}\r\n\r\n`),
    file.content,
    Buffer.from(`\r\n--${BOUNDARY}--\r\n`),
  ]);
}

async function uploadPdf(app: FastifyInstance, actor: ActorKey | null, accountId: string, content: Buffer, name = 'Extrato Novembro.pdf') {
  const response = await app.inject({
    method: 'POST',
    url: `/api/finance/bank-accounts/${accountId}/statements/pdf`,
    headers: { ...(actor ? { 'x-test-actor': actor } : {}), 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
    payload: multipart({ name, content }),
  });
  return { status: response.statusCode, body: (response.body ? response.json() : {}) as Body };
}

async function send(app: FastifyInstance, actor: ActorKey | null, method: 'GET' | 'POST', url: string, payload?: unknown) {
  const response = await app.inject({
    method,
    url,
    headers: actor ? { 'x-test-actor': actor } : {},
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
  return { status: response.statusCode, body: (response.body ? response.json() : {}) as Body };
}

const batchUrl = (accountId: string, batchId: string) => `/api/finance/bank-accounts/${accountId}/statements/pdf/${batchId}`;
const listTransactions = (app: FastifyInstance, accountId = ACCOUNT_A) => send(app, 'financeiro', 'GET', `/api/finance/bank-transactions?bankAccountId=${accountId}`);
const listImports = (app: FastifyInstance, accountId = ACCOUNT_A) => send(app, 'financeiro', 'GET', `/api/finance/bank-accounts/${accountId}/statements`);

describe('F3-PDF: rotas novas (junção em app.ts, inventário, política e OpenAPI)', () => {
  it('registra as 5 rotas do PDF (as do OFX continuam as mesmas)', async () => {
    const { routes } = await buildFixture();
    expect(routes.filter((route) => route.includes('/statements/pdf')).sort()).toEqual([
      'GET /api/finance/bank-accounts/:id/statements/pdf',
      'GET /api/finance/bank-accounts/:id/statements/pdf/:batchId',
      'POST /api/finance/bank-accounts/:id/statements/pdf',
      'POST /api/finance/bank-accounts/:id/statements/pdf/:batchId/discard',
      'POST /api/finance/bank-accounts/:id/statements/pdf/:batchId/review',
    ]);
  });
});

describe('F3-PDF: extração em rascunho', () => {
  it('PDF do leiaute A → 201 rascunho `extraido` com linhas, totais e differenceCents 0; NADA no extrato ainda', async () => {
    const { app, auditStore } = await buildFixture();
    const response = await uploadPdf(app, 'financeiro', ACCOUNT_A, layoutAPdf());
    expect(response.status).toBe(201);
    const draft = response.body.data;
    expect(draft).toMatchObject({
      status: 'extraido', layout: 'valor-cd', reused: false, bankAccountId: ACCOUNT_A, pageCount: 1,
      periodFrom: '2026-11-01', periodTo: '2026-11-30', openingBalanceCents: 1_000_000, closingBalanceCents: 1_113_365,
      linesSumCents: 113_365, expectedChangeCents: 113_365, differenceCents: 0, totalLines: 3, flaggedLines: 0, importId: null,
    });
    expect(draft.fileLabel).toBe('extrato-pdf-valor-cd-2026-11-01-a-2026-11-30.pdf');
    expect(JSON.stringify(draft)).not.toContain('Extrato Novembro');
    expect(draft.lines.map((line: any) => [line.lineNo, line.postedOn, line.amountCents, line.decision, line.reasons])).toEqual([ // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre
      [1, '2026-11-03', 150_000, 'pendente', []],
      [2, '2026-11-05', -32_045, 'pendente', []],
      [3, '2026-11-10', -4_590, 'pendente', []],
    ]);
    // Rascunho não é extrato: nem lançamento, nem importação.
    expect((await listTransactions(app)).body.data.total).toBe(0);
    expect((await listImports(app)).body.data.total).toBe(0);
    const extracted = auditStore.rows.filter((record) => record.action === 'bank.statement_pdf_extracted');
    expect(extracted).toHaveLength(1);
    expect(JSON.stringify(extracted[0])).not.toMatch(/CLIENTE EXEMPLO|PIX RECEBIDO/u);
  });

  it('os 3 leiautes viram rascunho na mesma conta (cada um com o seu leiaute)', async () => {
    const { app } = await buildFixture();
    const layouts = [];
    for (const pdf of [layoutAPdf(), layoutBPdf(), layoutCPdf()]) {
      const response = await uploadPdf(app, 'financeiro', ACCOUNT_A, pdf);
      expect(response.status).toBe(201);
      layouts.push([response.body.data.layout, response.body.data.totalLines, response.body.data.differenceCents]);
    }
    expect(layouts).toEqual([['valor-cd', 3, 0], ['credito-debito', 4, 0], ['agrupado-por-dia', 3, 0]]);
    const list = await send(app, 'contador', 'GET', `/api/finance/bank-accounts/${ACCOUNT_A}/statements/pdf`);
    expect(list.status).toBe(200);
    expect(list.body.data.total).toBe(3);
    expect(list.body.data.items[0]).not.toHaveProperty('lines');
  });

  it('o mesmo PDF duas vezes → 200 reused com o MESMO rascunho (nada novo)', async () => {
    const { app } = await buildFixture();
    const first = await uploadPdf(app, 'financeiro', ACCOUNT_A, layoutBPdf());
    const again = await uploadPdf(app, 'financeiro', ACCOUNT_A, layoutBPdf(), 'outro-nome.pdf');
    expect(again.status).toBe(200);
    expect(again.body.data).toMatchObject({ batchId: first.body.data.batchId, reused: true, status: 'extraido' });
    const list = await send(app, 'financeiro', 'GET', `/api/finance/bank-accounts/${ACCOUNT_A}/statements/pdf`);
    expect(list.body.data.total).toBe(1);
  });

  it('escaneado e com senha: 422 com a mensagem em português; nada gravado', async () => {
    const { app } = await buildFixture();
    const scanned = await uploadPdf(app, 'financeiro', ACCOUNT_A, scannedPdf());
    expect(scanned.status).toBe(422);
    expect(scanned.body.error).toMatchObject({ code: 'STATEMENT_PDF_NO_TEXT' });
    expect(scanned.body.error!.message).toMatch(/escaneado/u);
    const locked = await uploadPdf(app, 'financeiro', ACCOUNT_A, passwordPdf());
    expect(locked.status).toBe(422);
    expect(locked.body.error).toMatchObject({ code: 'STATEMENT_PDF_ENCRYPTED' });
    const list = await send(app, 'financeiro', 'GET', `/api/finance/bank-accounts/${ACCOUNT_A}/statements/pdf`);
    expect(list.body.data.total).toBe(0);
  });

  it('arquivo que não é PDF → 415 STATEMENT_PDF_REQUIRED', async () => {
    const { app } = await buildFixture();
    const response = await uploadPdf(app, 'financeiro', ACCOUNT_A, Buffer.from('OFXHEADER:100\n'), 'extrato.ofx');
    expect(response.status).toBe(415);
    expect(response.body.error?.code).toBe('STATEMENT_PDF_REQUIRED');
  });

  it('o envio de PDF na rota do OFX/CSV continua 415, agora apontando a importação com conferência', async () => {
    const { app } = await buildFixture();
    const response = await app.inject({
      method: 'POST',
      url: `/api/finance/bank-accounts/${ACCOUNT_A}/statements`,
      headers: { 'x-test-actor': 'financeiro', 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
      payload: multipart({ name: 'extrato.pdf', content: layoutAPdf() }),
    });
    expect(response.statusCode).toBe(415);
    expect(response.json().error.code).toBe('STATEMENT_PDF_NOT_SUPPORTED');
    expect(response.json().error.message).toMatch(/confer/u);
  });
});

describe('F3-PDF: conferência humana e importação', () => {
  it('conferir importa pelo pipeline do extrato: lançamentos pendentes, importação `pdf`, gancho da conciliação e auditoria', async () => {
    const { app, hookCalls, auditStore } = await buildFixture();
    const draft = (await uploadPdf(app, 'financeiro', ACCOUNT_A, layoutAPdf())).body.data;
    const review = await send(app, 'financeiro', 'POST', `${batchUrl(ACCOUNT_A, draft.batchId)}/review`, {});
    expect(review.status).toBe(200);
    expect(review.body.data).toMatchObject({ batchId: draft.batchId, status: 'importado', newLines: 3, duplicateLines: 0, excludedLines: 0, differenceCents: 0, differenceAccepted: false });
    const transactions = (await listTransactions(app)).body.data;
    expect(transactions.total).toBe(3);
    expect(transactions.items.map((item: any) => [item.postedOn, item.amountCents, item.status, item.importId])).toEqual([ // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre
      ['2026-11-10', -4_590, 'pendente', review.body.data.importId],
      ['2026-11-05', -32_045, 'pendente', review.body.data.importId],
      ['2026-11-03', 150_000, 'pendente', review.body.data.importId],
    ]);
    expect(transactions.items.find((item: any) => item.amountCents === 150_000).description).toBe('PIX RECEBIDO CLIENTE EXEMPLO LTDA'); // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre
    const imports = (await listImports(app)).body.data.items;
    expect(imports).toHaveLength(1);
    expect(imports[0]).toMatchObject({ id: review.body.data.importId, source: 'pdf', fileName: 'extrato-pdf-valor-cd-2026-11-01-a-2026-11-30.pdf', statementBalanceCents: 1_113_365,
      statementBalanceOn: '2026-11-30', periodFrom: '2026-11-01', periodTo: '2026-11-30' });
    expect(hookCalls).toHaveLength(1);
    expect(hookCalls[0]).toHaveLength(3);
    expect(auditStore.rows.map((record) => record.action)).toEqual(['bank.statement_pdf_extracted', 'bank.statement_pdf_reviewed', 'bank.statement_imported']);
    // Concluído: as linhas do rascunho (com o texto do extrato) saem; o lote guarda só números, hash e rótulo.
    const after = await send(app, 'financeiro', 'GET', batchUrl(ACCOUNT_A, draft.batchId));
    expect(after.body.data).toMatchObject({ status: 'importado', importId: review.body.data.importId, reviewedBy: 'user-fin', lines: [] });
    // Conferir de novo: 409 (o lote fechou).
    const twice = await send(app, 'financeiro', 'POST', `${batchUrl(ACCOUNT_A, draft.batchId)}/review`, {});
    expect(twice.status).toBe(409);
    expect(twice.body.error?.code).toBe('STATEMENT_PDF_BATCH_CLOSED');
  });

  it('o mesmo PDF depois de importado → reused (importado), nada duplica; PDF que repete o período só traz a linha nova', async () => {
    const { app } = await buildFixture();
    const draft = (await uploadPdf(app, 'financeiro', ACCOUNT_A, layoutAPdf())).body.data;
    await send(app, 'financeiro', 'POST', `${batchUrl(ACCOUNT_A, draft.batchId)}/review`, {});
    const again = await uploadPdf(app, 'financeiro', ACCOUNT_A, layoutAPdf());
    expect(again.status).toBe(200);
    expect(again.body.data).toMatchObject({ batchId: draft.batchId, reused: true, status: 'importado' });
    expect((await listTransactions(app)).body.data.total).toBe(3);
    // Outro PDF (bytes diferentes: saldo final digitado de outro jeito) com as MESMAS linhas → nenhuma nova.
    const overlap = (await uploadPdf(app, 'financeiro', ACCOUNT_A, layoutAPdf({ closing: '11.133,65 C ' }))).body.data;
    expect(overlap.batchId).not.toBe(draft.batchId);
    const review = await send(app, 'financeiro', 'POST', `${batchUrl(ACCOUNT_A, overlap.batchId)}/review`, {});
    expect(review.body.data).toMatchObject({ newLines: 0, duplicateLines: 3 });
    expect((await listTransactions(app)).body.data.total).toBe(3);
  });

  it('soma que não bate: conferir sem aceitar → 422 com differenceCents; aceitando explicitamente → importa', async () => {
    const { app, auditStore } = await buildFixture();
    const draft = (await uploadPdf(app, 'financeiro', ACCOUNT_A, layoutAPdf({ closing: '11.000,00 C' }))).body.data;
    expect(draft.differenceCents).toBe(-13_365);
    const refused = await send(app, 'financeiro', 'POST', `${batchUrl(ACCOUNT_A, draft.batchId)}/review`, {});
    expect(refused.status).toBe(422);
    expect(refused.body.error).toMatchObject({ code: 'STATEMENT_PDF_DIFFERENCE_NOT_ACCEPTED', details: { differenceCents: -13_365 } });
    expect((await listTransactions(app)).body.data.total).toBe(0);
    const accepted = await send(app, 'financeiro', 'POST', `${batchUrl(ACCOUNT_A, draft.batchId)}/review`, { acceptDifference: true });
    expect(accepted.status).toBe(200);
    expect(accepted.body.data).toMatchObject({ status: 'importado', differenceCents: -13_365, differenceAccepted: true, newLines: 3 });
    const reviewed = auditStore.rows.find((record) => record.action === 'bank.statement_pdf_reviewed');
    expect(reviewed?.changes).toMatchObject({ differenceCents: [null, -13_365], differenceAccepted: [null, true] });
  });

  it('linhas duvidosas: sem decisão explícita → 422 (lista as linhas); com decisão e correção → só entra o confirmado', async () => {
    const { app } = await buildFixture();
    const draft = (await uploadPdf(app, 'financeiro', ACCOUNT_A, layoutADoubtfulPdf())).body.data;
    expect(draft.flaggedLines).toBe(4);
    const byNo = (lineNo: number) => draft.lines.find((line: { lineNo: number }) => line.lineNo === lineNo);
    expect(byNo(7)).toMatchObject({ amountCents: null, reasons: ['valor_ilegivel'] });

    const missing = await send(app, 'financeiro', 'POST', `${batchUrl(ACCOUNT_A, draft.batchId)}/review`, { acceptDifference: true });
    expect(missing.status).toBe(422);
    expect(missing.body.error?.code).toBe('STATEMENT_PDF_REVIEW_INVALID');
    expect(missing.body.error?.details?.lines).toEqual([
      { lineNo: 4, problem: 'confirmacao_obrigatoria' }, { lineNo: 5, problem: 'confirmacao_obrigatoria' },
      { lineNo: 6, problem: 'confirmacao_obrigatoria' }, { lineNo: 7, problem: 'confirmacao_obrigatoria' },
    ]);

    // Confirmar a linha 7 sem valor legível não basta: precisa digitar o valor.
    const noAmount = await send(app, 'financeiro', 'POST', `${batchUrl(ACCOUNT_A, draft.batchId)}/review`, {
      acceptDifference: true,
      lines: [{ id: byNo(4).id, decision: 'importar' }, { id: byNo(5).id, decision: 'excluir' }, { id: byNo(6).id, decision: 'importar' }, { id: byNo(7).id, decision: 'importar' }],
    });
    expect(noAmount.status).toBe(422);
    expect(noAmount.body.error?.details?.lines).toEqual([{ lineNo: 7, problem: 'valor_ou_data_ausente' }]);
    expect((await listTransactions(app)).body.data.total).toBe(0);

    const ok = await send(app, 'financeiro', 'POST', `${batchUrl(ACCOUNT_A, draft.batchId)}/review`, {
      lines: [
        { id: byNo(4).id, decision: 'importar', amountCents: -9_990 },
        { id: byNo(5).id, decision: 'excluir' },
        { id: byNo(6).id, decision: 'importar' },
        { id: byNo(7).id, decision: 'importar', amountCents: -12_340, description: 'TRANSFERENCIA ENVIADA (conferida)' },
      ],
      acceptDifference: true,
    });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ status: 'importado', newLines: 6, excludedLines: 1 });
    const items = (await listTransactions(app)).body.data.items as Array<{ amountCents: number; description: string; postedOn: string }>;
    expect(items.map((item) => item.amountCents).sort((a, b) => a - b)).toEqual([-32_045, -12_340, -9_990, -4_590, 100, 150_000]);
    expect(items.find((item) => item.amountCents === -12_340)?.description).toBe('TRANSFERENCIA ENVIADA (conferida)');
    expect(items.some((item) => item.postedOn === '2026-12-15')).toBe(false);
  });

  it('correção com data fora do período ou valor zero é recusada; linha de outro lote é desconhecida', async () => {
    const { app } = await buildFixture();
    const draft = (await uploadPdf(app, 'financeiro', ACCOUNT_A, layoutAPdf())).body.data;
    const other = (await uploadPdf(app, 'financeiro', ACCOUNT_A, layoutBPdf())).body.data;
    const outside = await send(app, 'financeiro', 'POST', `${batchUrl(ACCOUNT_A, draft.batchId)}/review`, { lines: [{ id: draft.lines[0].id, postedOn: '2027-01-02' }] });
    expect(outside.status).toBe(422);
    expect(outside.body.error?.details?.lines).toEqual([{ lineNo: 1, problem: 'data_fora_do_periodo' }]);
    const zero = await send(app, 'financeiro', 'POST', `${batchUrl(ACCOUNT_A, draft.batchId)}/review`, { lines: [{ id: draft.lines[0].id, amountCents: 0 }] });
    expect(zero.status).toBe(400);
    const foreign = await send(app, 'financeiro', 'POST', `${batchUrl(ACCOUNT_A, draft.batchId)}/review`, { lines: [{ id: other.lines[0].id, decision: 'excluir' }] });
    expect(foreign.status).toBe(422);
    expect(foreign.body.error?.details?.lines).toEqual([{ lineNo: null, problem: 'linha_desconhecida' }]);
    const allOut = await send(app, 'financeiro', 'POST', `${batchUrl(ACCOUNT_A, draft.batchId)}/review`, {
      lines: draft.lines.map((line: { id: string }) => ({ id: line.id, decision: 'excluir' })),
    });
    expect(allOut.status).toBe(422);
    expect(allOut.body.error?.code).toBe('STATEMENT_PDF_NOTHING_TO_IMPORT');
    expect((await listTransactions(app)).body.data.total).toBe(0);
  });

  it('descartar: o lote fecha, as linhas saem, nada entra no extrato; enviar o mesmo PDF depois cria um rascunho novo', async () => {
    const { app, auditStore } = await buildFixture();
    const draft = (await uploadPdf(app, 'financeiro', ACCOUNT_A, layoutCPdf())).body.data;
    const discard = await send(app, 'financeiro', 'POST', `${batchUrl(ACCOUNT_A, draft.batchId)}/discard`, {});
    expect(discard.status).toBe(200);
    expect(discard.body.data).toMatchObject({ batchId: draft.batchId, status: 'descartado' });
    expect((await send(app, 'financeiro', 'GET', batchUrl(ACCOUNT_A, draft.batchId))).body.data).toMatchObject({ status: 'descartado', lines: [] });
    expect((await send(app, 'financeiro', 'POST', `${batchUrl(ACCOUNT_A, draft.batchId)}/review`, {})).status).toBe(409);
    expect((await listTransactions(app)).body.data.total).toBe(0);
    const again = await uploadPdf(app, 'financeiro', ACCOUNT_A, layoutCPdf());
    expect(again.status).toBe(201);
    expect(again.body.data.batchId).not.toBe(draft.batchId);
    expect(auditStore.rows.some((record) => record.action === 'bank.statement_pdf_discarded')).toBe(true);
  });
});

describe('F3-PDF: acesso, escopo de conta e isolamento de empresa', () => {
  it('sem sessão 401; vendedor 403; contador só lê (403 para enviar, conferir e descartar)', async () => {
    const { app } = await buildFixture();
    expect((await uploadPdf(app, null, ACCOUNT_A, layoutAPdf())).status).toBe(401);
    expect((await uploadPdf(app, 'vendedor', ACCOUNT_A, layoutAPdf())).status).toBe(403);
    expect((await uploadPdf(app, 'contador', ACCOUNT_A, layoutAPdf())).status).toBe(403);
    const draft = (await uploadPdf(app, 'dono', ACCOUNT_A, layoutAPdf())).body.data;
    expect((await send(app, 'contador', 'GET', batchUrl(ACCOUNT_A, draft.batchId))).status).toBe(200);
    expect((await send(app, 'contador', 'POST', `${batchUrl(ACCOUNT_A, draft.batchId)}/review`, {})).status).toBe(403);
    expect((await send(app, 'contador', 'POST', `${batchUrl(ACCOUNT_A, draft.batchId)}/discard`, {})).status).toBe(403);
    expect((await send(app, 'vendedor', 'GET', batchUrl(ACCOUNT_A, draft.batchId))).status).toBe(403);
  });

  it('perfil só da conta B: a conta A e o lote dela respondem 404 (como inexistentes)', async () => {
    const { app } = await buildFixture();
    const draft = (await uploadPdf(app, 'dono', ACCOUNT_A, layoutAPdf())).body.data;
    expect((await uploadPdf(app, 'contaB', ACCOUNT_A, layoutAPdf())).status).toBe(404);
    expect((await send(app, 'contaB', 'GET', batchUrl(ACCOUNT_A, draft.batchId))).status).toBe(404);
    expect((await send(app, 'contaB', 'POST', `${batchUrl(ACCOUNT_A, draft.batchId)}/review`, {})).status).toBe(404);
    expect((await uploadPdf(app, 'contaB', ACCOUNT_B, layoutAPdf())).status).toBe(201);
  });

  it('o lote de uma conta não abre pela outra conta; outra empresa não vê nem confere (404)', async () => {
    const { app } = await buildFixture();
    const draft = (await uploadPdf(app, 'dono', ACCOUNT_A, layoutAPdf())).body.data;
    expect((await send(app, 'dono', 'GET', batchUrl(ACCOUNT_A2, draft.batchId))).status).toBe(404);
    expect((await send(app, 'outraEmpresa', 'GET', batchUrl(ACCOUNT_A, draft.batchId))).status).toBe(404);
    expect((await send(app, 'outraEmpresa', 'POST', `${batchUrl(ACCOUNT_A, draft.batchId)}/review`, {})).status).toBe(404);
    expect((await send(app, 'outraEmpresa', 'GET', `/api/finance/bank-accounts/${ACCOUNT_OTHER_COMPANY}/statements/pdf`)).body.data.total).toBe(0);
    // O mesmo PDF na outra empresa é outro rascunho (o hash vale por conta).
    const other = await uploadPdf(app, 'outraEmpresa', ACCOUNT_OTHER_COMPANY, layoutAPdf());
    expect(other.status).toBe(201);
    expect(other.body.data.batchId).not.toBe(draft.batchId);
  });

  it('lote inexistente ou id fora do formato → 404', async () => {
    const { app } = await buildFixture();
    expect((await send(app, 'dono', 'GET', batchUrl(ACCOUNT_A, '77777777-7777-4777-8777-777777777777'))).status).toBe(404);
    expect((await send(app, 'dono', 'GET', batchUrl(ACCOUNT_A, 'nao-e-uuid'))).status).toBe(404);
  });
});

describe('F3-PDF: rascunho esquecido expira (rotina extrato-pdf-expiracao)', () => {
  it('rascunho `extraido` há mais de 30 dias é descartado e as linhas saem; importado e rascunho novo não mudam', async () => {
    let now = new Date('2026-12-01T12:00:00Z');
    const statements = new InMemoryStatementsRepository({ accounts: [{ scope: scopeA, id: ACCOUNT_A, bankCode: '001', branch: '1', accountNumber: '2', active: true }] });
    const pdfs = new InMemoryStatementPdfRepository(statements, () => now);
    const service = new StatementPdfService({ statements, pdfs, importer: new StatementImportService(statements), now: () => now });
    const actor = { actorId: 'user-fin', audit: async () => undefined };
    const forgotten = await service.upload(actor, scopeA, { bankAccountId: ACCOUNT_A, content: layoutAPdf() });
    const imported = await service.upload(actor, scopeA, { bankAccountId: ACCOUNT_A, content: layoutBPdf() });
    await pdfs.transaction(scopeA, (tx) => service.review(tx, actor, scopeA, ACCOUNT_A, imported.batchId, {}));
    expect(forgotten.expiresAt).toBe('2026-12-31T12:00:00.000Z');

    now = new Date('2026-12-31T11:59:59Z');
    expect(await pdfs.transaction(scopeA, (tx) => service.expireDrafts(tx, scopeA))).toBe(0);
    now = new Date('2026-12-31T12:00:01Z');
    const fresh = await service.upload(actor, scopeA, { bankAccountId: ACCOUNT_A, content: layoutCPdf() });
    expect(await pdfs.transaction(scopeA, (tx) => service.expireDrafts(tx, scopeA))).toBe(1);
    const read = (batchId: string) => pdfs.transaction(scopeA, (tx) => service.get(tx, scopeA, ACCOUNT_A, batchId));
    expect(await read(forgotten.batchId)).toMatchObject({ status: 'descartado', concludedBy: 'sistema:expiracao-rascunho-pdf', lines: [] });
    expect(await read(imported.batchId)).toMatchObject({ status: 'importado' });
    expect((await read(fresh.batchId)).status).toBe('extraido');
    expect(statementPdfExpiryFinanceJob).toMatchObject({ name: 'extrato-pdf-expiracao', oncePerBusinessDay: true, everyMs: 86_400_000 });
  });
});
