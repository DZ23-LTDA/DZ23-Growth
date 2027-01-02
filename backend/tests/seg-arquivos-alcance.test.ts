import { createHash, randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, sendAs } from './helpers/access-members.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';

/*
 * Documentos e anexos de conversa seguem "só os seus" em toda porta: listar, contar, abrir, concluir envio, baixar, compartilhar,
 * retirar o link, apagar e reenviar numa mensagem. O que está fora do alcance responde como o inexistente (mesmo status e corpo).
 */
const scope = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const ANA = 'vendedor-1';
const BIA = 'atendente-1';
const CHEFE = 'admin-1';
const ALL = ['view', 'create', 'edit', 'delete', 'approve'] as const;
const SO_OS_SEUS: EffectiveAccess = {
  profileId: 'p', profileName: 'Só os seus', isOwner: false,
  grants: (['documents', 'inbox'] as const).map((resource) => ({ resource, actions: [...ALL], ownOnly: true })),
  scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
};
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');

let app: FastifyInstance;
let close: (() => Promise<void>) | undefined;

async function start() {
  const context = await buildTestApp({}, {
    ...accessTestMemberData(),
    billing: cobrancaComPlano('business', scope.tenantId, scope.companyId),
    moduleAccess: new InMemoryWorkspaceModuleAccessService(new Set(['documents', 'inbox'])),
  });
  app = context.app;
  close = () => context.close();
  const original = app.access.forRequest.bind(app.access);
  vi.spyOn(app.access, 'forRequest').mockImplementation(async (request: FastifyRequest) => (
    request.actor?.id === ANA || request.actor?.id === BIA ? SO_OS_SEUS : original(request)));
  const objects = new Map<string, { body: Buffer; contentType: string }>();
  vi.spyOn(app.storage, 'putObject').mockImplementation(async (input) => { objects.set(input.key, { body: Buffer.from(input.body as Uint8Array), contentType: input.contentType ?? '' }); return undefined as never; });
  vi.spyOn(app.storage, 'getObject').mockImplementation(async (key) => objects.get(key as string) as never);
  vi.spyOn(app.storage, 'deleteObject').mockResolvedValue(undefined as never);
  vi.spyOn(app.storage, 'createSignedUploadUrl').mockResolvedValue('https://arquivos.exemplo.test/enviar');
  vi.spyOn(app.storage, 'createSignedDownloadUrl').mockResolvedValue('https://arquivos.exemplo.test/baixar');
}

afterEach(async () => { vi.restoreAllMocks(); await close?.(); close = undefined; });

const data = <T>(response: { body: string }): T => (JSON.parse(response.body) as { data: T }).data;
const upload = (filename = 'arquivo.pdf') => ({ filename, mimeType: 'application/pdf', sizeBytes: PDF.length, sha256: createHash('sha256').update(PDF).digest('hex') });

async function newUpload(actor: string, filename?: string): Promise<string> {
  const response = await sendAs(app, actor, { method: 'POST', url: '/api/documents/uploads', payload: upload(filename) });
  expect(response.statusCode, response.body).toBe(200);
  return data<{ uploadSession: { id: string } }>(response).uploadSession.id;
}
async function newDocument(actor: string, filename?: string): Promise<string> {
  const response = await sendAs(app, actor, { method: 'POST', url: `/api/documents/uploads/${await newUpload(actor, filename)}/content`, payload: { contentBase64: PDF.toString('base64') } });
  expect(response.statusCode, response.body).toBe(200);
  return data<{ id: string }>(response).id;
}
async function newAttachment(actor: string, ready = true): Promise<string> {
  const asked = await sendAs(app, actor, { method: 'POST', url: '/api/assets/upload-requests', payload: { ...upload(), purpose: 'attachment' } });
  expect(asked.statusCode, asked.body).toBe(200);
  const id = data<{ asset: { id: string } }>(asked).asset.id;
  if (ready) expect((await sendAs(app, actor, { method: 'POST', url: `/api/assets/${id}/content`, payload: { contentBase64: PDF.toString('base64') } })).statusCode).toBe(200);
  return id;
}
async function conversationOf(assignee: string | undefined): Promise<string> {
  const queue = await app.inbox.createQueue({ ...scope, actorId: CHEFE, name: `Fila ${randomUUID().slice(0, 8)}` } as never);
  const repository = (app.inbox as unknown as { repository: { conversations: Array<Record<string, unknown>> } }).repository;
  const now = new Date();
  const id = randomUUID();
  repository.conversations.push({ ...scope, id, queueId: queue.id, customerName: 'Cliente', channel: 'web_chat', status: 'open', priority: 'normal', version: 1, unreadCount: 0, createdAt: now, updatedAt: now, ...(assignee ? { assigneeActorId: assignee } : {}) });
  return id;
}
async function attach(conversationId: string, mediaAssetId: string): Promise<void> {
  const repository = (app.inbox as unknown as { repository: { messages: Array<Record<string, unknown>> } }).repository;
  repository.messages.push({ ...scope, id: randomUUID(), conversationId, direction: 'outbound', kind: 'document', body: '', mentions: [], mediaAssetId, deliveryStatus: 'sent', idempotencyKey: randomUUID(), createdAt: new Date() });
}

/** A rota responde ao registro de outra pessoa exatamente como ao que não existe. */
async function expectHidden(actor: string, route: (id: string) => { method: 'GET' | 'POST' | 'DELETE'; url: string; payload?: unknown }, id: string) {
  const [foreign, missing] = [await sendAs(app, actor, route(id)), await sendAs(app, actor, route(randomUUID()))];
  const shape = (response: typeof foreign) => ({ status: response.statusCode, error: (JSON.parse(response.body) as { error?: unknown }).error });
  expect(missing.statusCode, missing.body).toBe(404);
  expect(shape(foreign), route('<id>').url).toEqual(shape(missing));
}

const DOCUMENT_ROUTES = [
  (id: string) => ({ method: 'POST' as const, url: `/api/documents/${id}/download-url`, payload: {} }),
  (id: string) => ({ method: 'POST' as const, url: `/api/documents/${id}/share`, payload: { expiresInSeconds: 3_600 } }),
  (id: string) => ({ method: 'DELETE' as const, url: `/api/documents/${id}/file` }),
];
const UPLOAD_ROUTES = [
  (id: string) => ({ method: 'POST' as const, url: `/api/documents/uploads/${id}/complete` }),
  (id: string) => ({ method: 'POST' as const, url: `/api/documents/uploads/${id}/content`, payload: { contentBase64: PDF.toString('base64') } }),
];
const ASSET_ROUTES = [
  (id: string) => ({ method: 'GET' as const, url: `/api/assets/${id}/download-url` }),
  (id: string) => ({ method: 'POST' as const, url: `/api/assets/${id}/complete` }),
  (id: string) => ({ method: 'POST' as const, url: `/api/assets/${id}/content`, payload: { contentBase64: PDF.toString('base64') } }),
  (id: string) => ({ method: 'DELETE' as const, url: `/api/assets/${id}` }),
];

describe('documentos com "só os seus"', () => {
  it('a lista e o total trazem só os próprios; quem vê a empresa vê todos', async () => {
    await start();
    const [meu, dela] = [await newDocument(ANA, 'meu.pdf'), await newDocument(BIA, 'dela.pdf')];
    const ids = async (actor: string) => data<Array<{ id: string }>>(await sendAs(app, actor, { method: 'GET', url: '/api/storage/documents' })).map((item) => item.id).sort();
    expect(await ids(ANA)).toEqual([meu]);
    expect(await ids(BIA)).toEqual([dela]);
    expect(await ids('dono-1')).toEqual([meu, dela].sort());
  });

  it('baixar, compartilhar e apagar: o de outra pessoa responde como inexistente e nada muda; o próprio funciona', async () => {
    await start();
    const [meu, dela] = [await newDocument(ANA), await newDocument(BIA)];
    for (const route of DOCUMENT_ROUTES) await expectHidden(ANA, route, dela);
    expect((await sendAs(app, BIA, DOCUMENT_ROUTES[0]!(dela))).statusCode).toBe(200);
    for (const route of DOCUMENT_ROUTES) expect((await sendAs(app, ANA, route(meu))).statusCode).toBe(200);
  });

  it('o envio em andamento é de quem o abriu, e a chave de repetição também', async () => {
    await start();
    const dela = await newUpload(BIA);
    for (const route of UPLOAD_ROUTES) await expectHidden(ANA, route, dela);
    const request = { ...scope, ...upload(), idempotencyKey: 'chave-igual-das-duas-0001', requestId: 'r' };
    const first = await app.documents.requestUpload({ ...request, actorId: ANA });
    const second = await app.documents.requestUpload({ ...request, actorId: BIA });
    const again = await app.documents.requestUpload({ ...request, actorId: ANA });
    expect(second.uploadSession.id).not.toBe(first.uploadSession.id);
    expect(again.uploadSession.id).toBe(first.uploadSession.id);
  });

  it('o documento continua de quem abriu o envio quando outra pessoa o conclui', async () => {
    await start();
    const sessao = await newUpload(ANA);
    const done = await sendAs(app, 'dono-1', UPLOAD_ROUTES[1]!(sessao));
    expect(done.statusCode, done.body).toBe(200);
    expect((await sendAs(app, ANA, DOCUMENT_ROUTES[0]!(data<{ id: string }>(done).id))).statusCode).toBe(200);
  });

  it('o link é do dono do documento: outra pessoa não o retira', async () => {
    await start();
    const dela = await newDocument(BIA);
    const share = data<{ share: { id: string } }>(await sendAs(app, BIA, DOCUMENT_ROUTES[1]!(dela))).share.id;
    const revoke = (id: string) => ({ method: 'DELETE' as const, url: `/api/documents/shares/${id}` });
    await expectHidden(ANA, revoke, share);
    expect((await sendAs(app, BIA, revoke(share))).statusCode).toBe(200);
  });
});

describe('anexos de conversa com "só os seus"', () => {
  it('sem conversa, o anexo é de quem enviou', async () => {
    await start();
    const pendente = await newAttachment(BIA, false);
    const pronto = await newAttachment(BIA);
    for (const route of ASSET_ROUTES) { await expectHidden(ANA, route, pendente); await expectHidden(ANA, route, pronto); }
    expect((await sendAs(app, BIA, ASSET_ROUTES[0]!(pronto))).statusCode).toBe(200);
  });

  it('na conversa, o anexo segue o responsável por ela, e não quem enviou', async () => {
    await start();
    const anexo = await newAttachment(BIA);
    await attach(await conversationOf(ANA), anexo);
    expect((await sendAs(app, ANA, ASSET_ROUTES[0]!(anexo))).statusCode).toBe(200);
    for (const route of ASSET_ROUTES) await expectHidden(BIA, route, anexo);
    const semDono = await newAttachment(CHEFE);
    await attach(await conversationOf(undefined), semDono);
    for (const route of ASSET_ROUTES) await expectHidden(ANA, route, semDono);
  });

  it('em duas conversas: quem tem uma delas baixa, mas não apaga o arquivo da outra', async () => {
    await start();
    const anexo = await newAttachment(ANA);
    await attach(await conversationOf(ANA), anexo);
    await attach(await conversationOf(BIA), anexo);
    expect((await sendAs(app, ANA, ASSET_ROUTES[0]!(anexo))).statusCode).toBe(200);
    expect((await sendAs(app, ANA, ASSET_ROUTES[3]!(anexo))).statusCode).toBe(403);
    expect((await app.assets.get(scope, anexo)).status).toBe('ready');
  });

  it('não entra numa mensagem nem num envio de teste o anexo fora do alcance', async () => {
    await start();
    const dela = await newAttachment(BIA);
    const minhaConversa = await conversationOf(ANA);
    await expectHidden(ANA, (mediaAssetId) => ({ method: 'POST', url: `/api/inbox/conversations/${minhaConversa}/messages`, payload: { body: 'segue', direction: 'outbound', kind: 'document', mediaAssetId } }), dela);
    await expectHidden(ANA, (mediaAssetId) => ({ method: 'POST', url: '/api/whatsapp/test-message', payload: { to: '5511999999999', text: 'segue', mediaAssetId } }), dela);
    const meu = await newAttachment(ANA);
    const sent = await sendAs(app, ANA, { method: 'POST', url: `/api/inbox/conversations/${minhaConversa}/messages`, payload: { body: 'segue', direction: 'outbound', kind: 'document', mediaAssetId: meu } });
    // O anexo próprio passa; a conversa de teste não tem destinatário no canal, e é só isso que falta.
    expect(JSON.parse(sent.body)).toMatchObject({ code: 'INBOX_OUTBOUND_RECIPIENT_MISSING' });
  });
});
