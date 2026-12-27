import { SignJWT } from 'jose';
import { describe, expect, it, vi } from 'vitest';

import { DocumentService, InMemoryDocumentRepository } from '../api/src/documents/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { createSofiaMemoryEngine } from '../api/src/ai/sofia/enterprise/sofia-enterprise.factory.js';
import { conversationMemoryId } from '../api/src/ai/sofia/memory/forget-record-memory.js';
import { SOFIA_CONTEXT_ACCESS } from '../api/src/ai/sofia/enterprise/sofia-enterprise.actions.js';
import { SofiaEnterpriseActionsService, SofiaEnterpriseService } from '../api/src/ai/sofia/index.js';
import { StorageError, StorageService } from '../api/src/storage/index.js';
import { MemoryIndex } from './helpers/ai-memory-index.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { validEnv } from './helpers/env.js';

import type { FastifyInstance } from 'fastify';
import type { QdrantClientAdapter } from '../api/src/ai/memory/index.js';
import type { SofiaOrchestratorService } from '../api/src/ai/sofia/index.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { ObjectStorageClient, PutObjectInput, SignedUrlInput, SignedUrlService, StoredObject } from '../api/src/storage/index.js';
import type { NormalizedWhatsAppInboundEvent } from '../api/src/whatsapp/index.js';
import type { WorkspaceRecordData, WorkspaceRecordsRepository } from '../api/src/workspace-records/index.js';

/*
 * SEG-13: o que a pessoa excluiu não volta pela memória da Sofia, por link compartilhado nem
 * por link assinado novo. Prova pela rota HTTP, com o índice e o armazenamento em memória.
 */

const articleId = '44444444-4444-4444-8444-444444444444';
const threadId = '55555555-5555-4555-8555-555555555555';
const scope = { tenantId: 'tenant_1', companyId: 'company-1' };

async function token(): Promise<string> {
  const now = Math.floor(Date.now() / 1_000);
  return new SignJWT({ tenantId: scope.tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ companyId: scope.companyId, tenantId: scope.tenantId }] } satisfies Partial<JwtClaimsPayload>)
    .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject('manager-1').setIssuedAt(now).setExpirationTime(now + 3_600)
    .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}

function stubRecord(app: FastifyInstance, record: WorkspaceRecordData): void {
  let live = true;
  vi.spyOn(app.workspaceRecords, 'get').mockImplementation(async (input) => (live && input.id === record.id ? record : undefined) as never);
  vi.spyOn(app.workspaceRecords, 'delete').mockImplementation(async (input) => { live = false; void input; return true as never; });
  vi.spyOn(app.workspaceModuleAccess, 'assertEnabled').mockResolvedValue(undefined as never);
}

async function appWithIndex() {
  const context = await buildTestApp({}, { billing: cobrancaComPlano('business', scope.tenantId, scope.companyId) });
  const index = new MemoryIndex();
  (context.app.aiMemory as unknown as { adapter: QdrantClientAdapter }).adapter = index;
  return { ...context, index, memory: createSofiaMemoryEngine(context.app)! };
}

describe('SEG-13: exclusão e memória da Sofia', () => {
  it('artigo excluído pela rota sai também do índice da Sofia; o de outra empresa fica', async () => {
    const context = await appWithIndex();
    try {
      const metadata = { origin: 'workspace-knowledge-base', articleId };
      await context.memory.remember({ ...scope, module: 'support', scope: 'company', content: 'Texto do artigo excluído', id: articleId, metadata });
      await context.memory.remember({ ...scope, companyId: 'company-2', module: 'support', scope: 'company', content: 'Artigo vivo da outra empresa', id: 'outro', metadata: { ...metadata, articleId: 'outro' } });
      stubRecord(context.app, { id: articleId, ...scope, title: 'Descontos' } as unknown as WorkspaceRecordData);
      const response = await context.app.inject({ method: 'DELETE', url: `/api/knowledge/${articleId}`, headers: { authorization: `Bearer ${await token()}` } });
      expect(response.statusCode, response.body).toBe(200);
      expect(context.index.all()).not.toContain('Texto do artigo excluído');
      expect(context.index.all()).toContain('Artigo vivo da outra empresa');
    } finally { await context.close(); }
  });

  it('artigo editado ou despublicado sai do índice na hora e volta a constar como não treinado', async () => {
    for (const change of [{ content: 'Texto novo' }, { status: 'Rascunho' }]) {
      const context = await appWithIndex();
      try {
        await context.memory.remember({ ...scope, module: 'support', scope: 'company', content: 'Texto antigo do artigo', id: articleId, metadata: { origin: 'workspace-knowledge-base', articleId } });
        const article = { id: articleId, ...scope, title: 'Descontos', category: 'Geral', content: 'Texto antigo do artigo', status: 'Publicado', trainedAt: '2026-12-01T00:00:00.000Z', memoryDocumentId: articleId } as unknown as WorkspaceRecordData;
        stubRecord(context.app, article);
        const update = vi.spyOn(context.app.workspaceRecords, 'update').mockImplementation(async (input) => ({ ...article, ...input.data }) as never);
        const response = await context.app.inject({ method: 'PATCH', url: `/api/knowledge/${articleId}`, headers: { authorization: `Bearer ${await token()}` }, payload: change });
        expect(response.statusCode, response.body).toBe(200);
        expect(context.index.all()).not.toContain('Texto antigo');
        expect(update.mock.calls[0]?.[0].data).toMatchObject({ ...change, trainedAt: null, memoryDocumentId: null });
      } finally { await context.close(); }
    }
  });

  it('editar o que não vai para a Sofia, ou salvar sem mudar nada, não desfaz o treino do artigo', async () => {
    for (const change of [{ title: 'Descontos', content: 'Texto do artigo' }, { status: 'Publicado' }, { featured: true }]) {
      const context = await appWithIndex();
      try {
        await context.memory.remember({ ...scope, module: 'support', scope: 'company', content: 'Texto do artigo', id: articleId, metadata: { origin: 'workspace-knowledge-base', articleId } });
        const article = { id: articleId, ...scope, title: 'Descontos', category: 'Geral', content: 'Texto do artigo', status: 'Publicado', trainedAt: '2026-12-01T00:00:00.000Z', memoryDocumentId: articleId } as unknown as WorkspaceRecordData;
        stubRecord(context.app, article);
        const update = vi.spyOn(context.app.workspaceRecords, 'update').mockImplementation(async (input) => ({ ...article, ...input.data }) as never);
        const response = await context.app.inject({ method: 'PATCH', url: `/api/knowledge/${articleId}`, headers: { authorization: `Bearer ${await token()}` }, payload: change });
        expect(response.statusCode, response.body).toBe(200);
        expect(context.index.all(), JSON.stringify(change)).toContain('Texto do artigo');
        expect(update.mock.calls[0]?.[0].data).not.toHaveProperty('trainedAt');
      } finally { await context.close(); }
    }
  });

  it('conversa excluída pela rota leva junto o que a Sofia guardou dela, em todos os módulos', async () => {
    const context = await appWithIndex();
    try {
      for (const [module, messageId] of [['conversations', 'wamid.1'], ['customers', 'wamid.1'], ['support', 'wamid.2'], ['support', 'wamid.outra']] as const) {
        await context.memory.remember({ ...scope, module, scope: 'company', content: `Texto ${module} ${messageId}`, id: conversationMemoryId('meta_whatsapp', messageId, messageId === 'wamid.1' ? 'in' : 'learning'), metadata: { origin: 'sofia-learning-loop', messageId } });
      }
      stubRecord(context.app, { id: threadId, ...scope, recordType: 'inbox_thread', messages: [{ id: 'wamid.1' }, { id: 'wamid.2' }] } as unknown as WorkspaceRecordData);
      const response = await context.app.inject({ method: 'DELETE', url: `/api/whatsapp/${threadId}`, headers: { authorization: `Bearer ${await token()}` } });
      expect(response.statusCode, response.body).toBe(200);
      expect(context.index.all()).toBe('Texto support wamid.outra');
    } finally { await context.close(); }
  });

  it('índice atrasado: artigo que não existe mais não entra na resposta, e o que existe entra com o texto de hoje', async () => {
    const prompts: string[] = [];
    const rows = { knowledge: [{ id: 'vivo', title: 'x', content: 'Texto do artigo vivo, como está hoje' }] } as unknown as Record<string, WorkspaceRecordData[]>;
    const records = {
      list: async (input: { page: number; pageSize: number }) => ({ items: [], total: 0, page: input.page, pageSize: input.pageSize }),
      get: async (input: { resource: string; id: string }) => (rows[input.resource] ?? []).find((item) => item.id === input.id),
      create: async () => ({ id: 'n' }), update: async () => ({ id: 'n' }),
    } as unknown as WorkspaceRecordsRepository;
    const route = {
      id: 'r', provider: 'web_chat', channelKey: 'c', ...scope, project: 'dz23', qdrantCollection: 'c', autoReplyEnabled: true, status: 'active', createdAt: '', updatedAt: '',
    } as const;
    const hit = (id: string, content: string) => ({ memoryDocumentId: id, content, score: 0.95, source: { type: 'ai-memory', ...scope, module: 'support', scope: 'company' }, metadata: { origin: 'workspace-knowledge-base', articleId: id } });
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      { resolveRoute: async () => route, hasConversationLog: async () => false, logConversation: async () => ({}), enqueueHuman: async () => ({}) } as unknown as SofiaOrchestratorService,
      { search: async () => [hit('apagado', 'Texto do artigo apagado'), hit('vivo', 'Texto do artigo vivo, antes da edição')], remember: async () => ({}) } as never,
      { generate: async (input) => { prompts.push(input.messages.map((message) => message.content).join('\n')); return { provider: 'deepseek', text: 'ok' }; } },
      undefined, new SofiaEnterpriseActionsService(records, undefined, async () => SOFIA_CONTEXT_ACCESS), { allowWithoutBillingInTest: true },
    );
    const event = { provider: 'web_chat', channel: 'web', channelKey: 'c', contactWaId: 'u', messages: [{ messageId: 'm', from: 'u', type: 'text', text: 'qual o horario de atendimento' }], statuses: [], rawEventHash: 'a' } as unknown as NormalizedWhatsAppInboundEvent;
    await service.process({ event, message: event.messages[0]! });
    expect(prompts.join()).toContain('Texto do artigo vivo, como está hoje');
    expect(prompts.join()).not.toContain('antes da edição');
    expect(prompts.join()).not.toContain('Texto do artigo apagado');
  });
});

class MemoryStorage implements ObjectStorageClient, SignedUrlService {
  readonly objects = new Map<string, StoredObject>();
  readonly ttls: number[] = [];
  async connect() {} async disconnect() {} async bucketExists() { return true; }
  async putObject(input: PutObjectInput) { this.objects.set(input.key, { key: input.key, body: Buffer.from(input.body), ...(input.contentType ? { contentType: input.contentType } : {}) }); }
  async getObject(_bucket: string, key: string) { const value = this.objects.get(key); if (!value) throw new StorageError('OBJECT_NOT_FOUND', 'missing'); return value; }
  async deleteObject(_bucket: string, key: string) { this.objects.delete(key); }
  async listObjects() { return [...this.objects.keys()]; }
  async createSignedUploadUrl(input: SignedUrlInput) { this.ttls.push(input.ttlSeconds); return `https://storage.example/${input.key}`; }
  async createSignedDownloadUrl(input: SignedUrlInput) { this.ttls.push(input.ttlSeconds); return `https://storage.example/${input.key}`; }
}

describe('SEG-13: arquivo excluído e link assinado', () => {
  it('depois de excluir: link compartilhado, link novo e objeto não existem mais; nenhum link passa de 15 minutos', async () => {
    const adapter = new MemoryStorage();
    const storage = new StorageService(ConfigService.fromEnv(validEnv()), adapter, adapter);
    const service = new DocumentService(new InMemoryDocumentRepository(), storage, 'placeholder-jwt-secret-at-least-32-chars');
    const { createHash } = await import('node:crypto');
    const body = Buffer.from('%PDF-1.7\nanexo\n%%EOF');
    const actor = { ...scope, actorId: 'dona', requestId: 'r' };
    const upload = await service.requestUpload({ ...actor, idempotencyKey: 'seg13-anexo-excluido-01', filename: 'anexo.pdf', mimeType: 'application/pdf', sizeBytes: body.byteLength, sha256: createHash('sha256').update(body).digest('hex') });
    const document = await service.uploadContent({ ...actor, uploadSessionId: upload.uploadSession.id, body });
    const share = await service.createShare({ ...actor, documentId: document.id, expiresInSeconds: 3600 });
    await expect(service.accessShare({ token: share.oneTimeToken, requestId: 'r' })).resolves.toBeDefined();
    for (const foreign of [{ ...scope, companyId: 'company-2' }, { ...scope, tenantId: 'tenant_2' }]) {
      await expect(service.downloadUrl({ ...foreign, documentId: document.id })).rejects.toMatchObject({ statusCode: 404 });
    }
    await service.deleteDocument({ ...actor, documentId: document.id });
    await expect(service.accessShare({ token: share.oneTimeToken, requestId: 'r' })).rejects.toMatchObject({ code: 'DOCUMENT_NOT_READY' });
    await expect(service.downloadUrl({ ...scope, documentId: document.id })).rejects.toMatchObject({ code: 'DOCUMENT_NOT_READY' });
    expect(adapter.objects.size).toBe(0);
    expect(Math.max(...adapter.ttls)).toBeLessThanOrEqual(900);
    for (const ttlSeconds of [0, -1, 901, Number.POSITIVE_INFINITY]) {
      await expect(storage.createSignedDownloadUrl({ key: 'x', ttlSeconds })).rejects.toThrow(/TTL/u);
    }
  });
});