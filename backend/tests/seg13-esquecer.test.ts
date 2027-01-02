import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { QdrantHttpClientAdapter, QdrantMemoryService, createQdrantMemoryConfig, memoryOwner } from '../api/src/ai/memory/index.js';
import { InMemorySofiaForgetAuditRepository, InMemorySofiaForgetIdempotencyRepository } from '../api/src/ai/sofia/index.js';
import { conversationErasePorts, sofiaForgetExecutor } from '../api/src/composition/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { withoutLock } from '../api/src/database/index.js';
import { PrivacyEraseJobs, conversationsResponseText, linkedAnonymizationResponseText } from '../api/src/privacy/subject-requests/index.js';
import { handleInternalSofiaForget } from '../api/src/routes/internal/index.js';
import { createTenantContext } from '../api/src/tenant/index.js';
import { MemoryIndex } from './helpers/ai-memory-index.js';
import { validEnv } from './helpers/env.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DatabaseService, WhileLocked } from '../api/src/database/index.js';
import type { ActorRole } from '../api/src/security/index.js';

/*
 * SEG-13: "esquecer" apaga de verdade a memória da Sofia, só do dono do pedido, e só responde "concluído" quando apagou.
 * As conversas, no banco, estão em seg13-conversas-do-titular.integration.test.ts.
 */
const config = (enabled: 'true' | 'false' = 'true') => ConfigService.fromEnv(validEnv({ AI_MEMORY_ENABLED: enabled }));

const reader = createTenantContext({ identity: { tenantId: 'tenant_1' }, scope: 'tenant', source: 'request_context', policy: { allowedCompanyIds: [] } });

async function setup(enabled: 'true' | 'false' = 'true') {
  const index = new MemoryIndex();
  const memory = new QdrantMemoryService(config(enabled), index);
  const put = async (tenantId: string, companyId: string | undefined, module: string, id: string) => {
    const name = memory.collectionName(tenantId, module);
    if (!index.documents.has(name)) await index.createCollection({ collectionName: name });
    await index.upsertDocument(name, { id, tenantId, module, content: `item ${id}`, metadata: { ...memoryOwner(tenantId, companyId) }, vector: [1] });
  };
  await put('tenant_1', 'company-1', 'support', 'a-suporte');
  await put('tenant_1', 'company-1', 'financial', 'a-financeiro');
  await put('tenant_1', 'company-2', 'support', 'b-suporte');
  await put('tenant_1', undefined, 'support', 'grupo-suporte');
  await put('tenant_2', 'company-1', 'support', 'outro-inquilino');
  const audit = new InMemorySofiaForgetAuditRepository();
  const idempotency = new InMemorySofiaForgetIdempotencyRepository();
  // Banco de mentira: as empresas do inquilino e nenhum processo aberto (com processo, no teste com Postgres).
  const database = {
    withTenantScope: async (_scope: unknown, work: (tx: unknown) => unknown) => work({ execute: async () => ({ rows: [] }) }),
    withTenantScopeThen: async (_scope: unknown, decide: (tx: unknown, hold: unknown) => Promise<unknown>, act: (decided: unknown, whileLocked: WhileLocked) => unknown) =>
      act(await decide({ execute: async () => ({ rows: [] }) }, async () => undefined), withoutLock),
    withTenantCompanyScope: async (_scope: unknown, work: (tx: unknown) => unknown) => work({ execute: async () => ({ rows: [{ id: 'company-1' }, { id: 'company-2' }] }) }),
  };
  const executor = sofiaForgetExecutor({ aiMemory: memory, assets: {}, database } as unknown as FastifyInstance);
  const forget = async (body: Record<string, unknown>, role: ActorRole = 'tenant_owner') => (await handleInternalSofiaForget(request(body, role), {
    useCaseDependencies: { auditRepository: audit, idempotencyRepository: idempotency, executor },
  })).data;
  return { index, audit, forget };
}

function request(body: Record<string, unknown>, role: ActorRole): FastifyRequest {
  const tenant = { tenantId: 'tenant_1', companyId: 'company-1', companyIds: ['company-1'] };
  return {
    id: 'pedido-1', authenticated: true, ip: '127.0.0.1', method: 'POST', url: '/api/internal/sofia/forget', headers: {}, routeOptions: { url: '/api/internal/sofia/forget' },
    actor: { id: 'dona-1', role, ...tenant },
    authContext: { actorId: 'dona-1', tenantId: 'tenant_1', role, allowedRoles: [role], companyIds: ['company-1'], issuedAt: 1, expiresAt: 2, isPlatformActor: false, isSystemActor: false },
    body: { tenantId: 'tenant_1', companyId: 'company-1', idempotencyKey: `chave-${JSON.stringify(body)}`, ...body },
  } as unknown as FastifyRequest;
}

describe('SEG-13: esquecer apaga de verdade', () => {
  it('empresa: saem todos os módulos dela; as outras empresas e o outro inquilino ficam', async () => {
    const { index, audit, forget } = await setup();
    await expect(forget({ scope: 'company' })).resolves.toMatchObject({ success: true, status: 'completed', physicalDeleteExecuted: true, erasedItems: 2 });
    expect(index.all().split('\n').sort()).toEqual(['item b-suporte', 'item grupo-suporte', 'item outro-inquilino']);
    const events = await audit.listByTenant(reader, 'tenant_1');
    expect(events.map((event) => event.action)).toEqual(['forget_requested', 'forget_validated', 'forget_completed']);
    expect(events.at(-1)?.payload.physicalDeleteExecuted).toBe(true);
  });

  it('módulo e documento: só o pedido; documento de outra empresa não sai', async () => {
    const { index, forget } = await setup();
    await expect(forget({ scope: 'memory_document', documentId: 'b-suporte' })).resolves.toMatchObject({ erasedItems: 0 });
    await expect(forget({ scope: 'memory_document', documentId: 'a-financeiro' })).resolves.toMatchObject({ erasedItems: 1 });
    await expect(forget({ scope: 'module', module: 'support' })).resolves.toMatchObject({ erasedItems: 1 });
    expect(index.all().split('\n').sort()).toEqual(['item b-suporte', 'item grupo-suporte', 'item outro-inquilino']);
  });

  it('inquilino inteiro: só com autorização explícita da dona, e nunca o inquilino vizinho', async () => {
    const { index, forget } = await setup();
    await expect(forget({ scope: 'tenant' })).rejects.toMatchObject({ statusCode: 403 });
    await expect(forget({ scope: 'tenant', explicitAllowTenantWide: true }, 'manager')).rejects.toMatchObject({ statusCode: 403 });
    expect(index.all()).toContain('item a-suporte');
    await expect(forget({ scope: 'tenant', explicitAllowTenantWide: true })).resolves.toMatchObject({ status: 'completed', erasedItems: 4 });
    expect(index.all()).toBe('item outro-inquilino');
  });

  it('índice fora do ar ou desligado: não diz que apagou, fica na trilha e a mesma chave pode ser repetida', async () => {
    const { index, audit, forget } = await setup();
    index.down = true;
    await expect(forget({ scope: 'company' })).rejects.toThrow();
    expect((await audit.listByTenant(reader, 'tenant_1')).at(-1)?.action).toBe('forget_failed');
    index.down = false;
    await expect(forget({ scope: 'company' })).resolves.toMatchObject({ status: 'completed', erasedItems: 2 });
    const off = await setup('false');
    await expect(off.forget({ scope: 'company' })).rejects.toMatchObject({ statusCode: 503, code: 'SOFIA_MEMORY_UNAVAILABLE' });
    expect(off.index.all()).toContain('item a-suporte');
  });

  it('por HTTP: conta e apaga com o mesmo filtro de dono, item e etiqueta', async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const adapter = new QdrantHttpClientAdapter(createQdrantMemoryConfig(config().env), async (url, init) => {
      calls.push({ path: new URL(String(url)).pathname, body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ result: { count: 2 } }), { status: 200 });
    });
    await expect(adapter.deleteWhere('dz23_t_support', { tenantId: 't', companyId: 'empresa-a', metadata: { customerId: 'c-1' } })).resolves.toBe(2);
    const filter = { must: [
      { key: 'metadata.tenantId', match: { value: 't' } }, { key: 'metadata.companyId', match: { value: 'empresa-a' } }, { key: 'metadata.customerId', match: { value: 'c-1' } },
    ] };
    expect(calls).toEqual([
      { path: '/collections/dz23_t_support/points/count', body: { filter, exact: true } }, { path: '/collections/dz23_t_support/points/delete', body: { filter } },
    ]);
  });
});

describe('SEG-13: resposta ao titular e migração', () => {
  it('a resposta diz quantas conversas saíram e quantas alguém conferiu e manteve', () => {
    const facts = { erased: 0, kept: 0, unsearchedPhones: 0, memoryChecked: true };
    expect(conversationsResponseText(facts)).toBe('');
    expect(conversationsResponseText({ ...facts, erased: 2 })).toBe('Conversas: 2 apagada(s), com as mensagens, os arquivos enviados e o que a Sofia guardou delas. Arquivo que também está em outra conversa continua nela.');
    expect(conversationsResponseText({ ...facts, kept: 1 })).toBe('1 conversa(s) ou registro(s) ficaram guardados, porque na conferência não deu para confirmar que são seus.');
    expect(conversationsResponseText({ ...facts, unsearchedPhones: 2 })).toBe('2 telefone(s) do seu cadastro estavam incompletos ou sem o código do país, e as conversas deles não foram procuradas. Se quiser que sejam, responda com o número inteiro, com DDD; se for de outro país, comece com + e o código do país.');
    expect(conversationsResponseText({ ...facts, memoryChecked: false })).toBe('A memória da Sofia está desligada neste servidor e não pôde ser conferida.');
    // Antes de apagar e conferir, a resposta não fala das conversas.
    expect(linkedAnonymizationResponseText([{ resource: 'conversations', anonymized: 2, doubtful: 1 }])).toEqual([]);
  });

  it('memória desligada: a resposta não afirma que a memória foi apagada', async () => {
    expect(conversationsResponseText({ erased: 1, kept: 0, unsearchedPhones: 0, memoryChecked: false }))
      .toBe('Conversas: 1 apagada(s), com as mensagens e os arquivos enviados. Arquivo que também está em outra conversa continua nela. A memória da Sofia está desligada neste servidor e não pôde ser conferida.');
    const off = new QdrantMemoryService(config('false'), new MemoryIndex());
    const ports = conversationErasePorts({ aiMemory: off, assets: {} } as unknown as FastifyInstance);
    await expect(ports.forgetMemory({ scope: { tenantId: 't', companyId: 'c' }, messageIds: ['m'], customerId: 'p', whileLocked: withoutLock })).resolves.toBe(false);
  });

  it('a falha do apagamento vai ao registro do servidor só com a etapa, o tipo e o código: sem mensagem, detalhe nem dado da pessoa', async () => {
    const failures: unknown[] = [];
    const row = { id: 'tarefa-1', request_id: null, message_ids: ['wamid.marina.1'], customer_id: 'p', memory_pending: true, file_ids: ['arquivo-1'], attempts: 1, response: null, legal_basis: null, created_by: 'dona' };
    const tx = { execute: async () => ({ rows: [row] }) };
    const database = {
      withTenantScope: async (_scope: unknown, work: (inner: typeof tx) => Promise<unknown>) => work(tx),
      withTenantScopeThen: async (_scope: unknown, decide: (inner: typeof tx, hold: unknown) => Promise<unknown>, act: (decided: unknown, whileLocked: WhileLocked) => unknown) => act(await decide(tx, async () => undefined), withoutLock),
    } as unknown as DatabaseService;
    const failing = (code: string) => async () => { throw Object.assign(new TypeError('Marina Alves não encontrada'), { code, detail: 'Key (phone)=(11988776655) already exists.', where: 'Marina Alves' }); };
    const jobs = new PrivacyEraseJobs(database, { memoryEnabled: () => true, forgetMemory: failing('23505'), removeFile: failing('Marina Alves') }, { onError: (failure) => { failures.push(failure); } });
    await expect(jobs.runWithoutRequest({ tenantId: 't', companyId: 'c' })).resolves.toEqual({ done: 0, failed: 1 });
    expect(failures).toEqual([{ step: 'MEMORY_UNAVAILABLE', errorType: 'TypeError', errorCode: '23505' }, { step: 'FILE_UNAVAILABLE', errorType: 'TypeError' }]);
  });

  it('a migração só cria a função da atividade, com empresa da transação, registro removido e só para a aplicação', () => {
    const name = '20261229000200_seg_atividade_de_conversa_apagada.sql';
    const read = (path: string) => {
      const url = new URL(`../api/src/database/migration/scripts/${path}`, import.meta.url);
      expect(existsSync(url), path).toBe(true);
      return readFileSync(url, 'utf8').split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
    };
    const up = read(name);
    expect(up).toContain("SET LOCAL lock_timeout = '5s';");
    expect(up).toContain("SET search_path TO 'pg_catalog'");
    expect(up).toContain('w.deleted_at IS NOT NULL');
    expect(up).toContain('PRIVACY_PURGE_SCOPE_MISMATCH');
    expect(up.match(/GRANT [^;]+;/gu)).toEqual(['GRANT EXECUTE ON FUNCTION dz23_private.privacy_purge_conversation_activity(text, text, uuid[]) TO dz23_app;']);
    expect(up).not.toMatch(/DELETE FROM|DROP |ALTER TABLE|DISABLE|POLICY/u);
    expect(read(`down/${name}`)).toContain('DROP FUNCTION dz23_private.privacy_purge_conversation_activity(text, text, uuid[]);');
  });
});
