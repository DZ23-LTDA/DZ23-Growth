import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { SignJWT } from 'jose';

import {
  AgentToolRegistry,
  AgentToolService,
  InMemoryAgentExecutionRepository,
  InMemoryAgentToolRepository,
} from '../api/src/agent-executions/index.js';
import { approvalClassFor } from '../api/src/agent-executions/agent-tool.types.js';
import { buildTestApp } from './helpers/app.js';

const agentA = {
  id: '11111111-1111-4111-8111-111111111111', tenantId: 'tenant-a', companyId: 'company-a',
  name: 'Sofia', type: 'Operações', tone: 'Natural', autonomy: 'Média', channels: ['whatsapp'], active: true, instructions: '',
};
const secret = 'agent-tools-test-secret-with-more-than-32-characters';

function fixture(now?: () => Date) {
  const taskEffect = vi.fn(async (_context, input: { title: string }) => ({ id: `task:${input.title}`, created: true }));
  const messageEffect = vi.fn(async (_context, input: { to: string; text: string }) => ({ messageId: `message:${input.to}`, sent: true }));
  const registry = new AgentToolRegistry();
  registry.register({
    name: 'tasks.create', title: 'Criar tarefa', description: 'Cria uma tarefa interna.', reversible: true, externalEffect: false,
    requiredPermission: 'workspace:data:write', inputSchema: z.object({ title: z.string().min(1) }).strict(),
    outputSchema: z.object({ id: z.string(), created: z.literal(true) }).strict(), explain: () => 'Criar uma tarefa interna com o conteúdo protegido.', execute: taskEffect,
  });
  registry.register({
    name: 'whatsapp.send_text', title: 'Enviar WhatsApp', description: 'Envia mensagem a terceiro.', reversible: false, externalEffect: true,
    requiredPermission: 'workspace:data:write', inputSchema: z.object({ to: z.string().regex(/^\d{8,15}$/u), text: z.string().min(1) }).strict(),
    outputSchema: z.object({ messageId: z.string(), sent: z.literal(true) }).strict(), explain: (input) => `Enviar uma mensagem de WhatsApp para o número final ${input.to.slice(-4)}.`, execute: messageEffect,
  });
  const agents = new InMemoryAgentExecutionRepository([agentA, { ...agentA, tenantId: 'tenant-b', companyId: 'company-b' }]);
  const repository = new InMemoryAgentToolRepository();
  const service = new AgentToolService(repository, agents, registry, secret, now);
  return { service, repository, taskEffect, messageEffect };
}

async function enable(service: AgentToolService, toolName: string, scope = { tenantId: 'tenant-a', companyId: 'company-a' }) {
  await service.setGrant({ ...scope, agentId: agentA.id, toolName, enabled: true, actorId: 'owner-a', requestId: `grant:${toolName}` });
}

describe('F5 agent tool safety boundary', () => {
  it.each([
    ['tasks.create', { title: 'Isolada' }, 'tenant-a:task:1'],
    ['whatsapp.send_text', { to: '5511999999999', text: 'Isolada' }, 'tenant-a:message:ab'],
  ])('is default deny and tenant A cannot use tenant B grant for %s', async (toolName, payload, idempotencyKey) => {
    const { service, taskEffect, messageEffect } = fixture();
    await enable(service, toolName, { tenantId: 'tenant-b', companyId: 'company-b' });
    await expect(service.request({ tenantId: 'tenant-a', companyId: 'company-a', agentId: agentA.id, toolName, payload, actorId: 'owner-a', requestId: 'request-a', idempotencyKey }))
      .rejects.toMatchObject({ code: 'AGENT_TOOL_NOT_ENABLED', statusCode: 403 });
    expect(taskEffect).not.toHaveBeenCalled();
    expect(messageEffect).not.toHaveBeenCalled();
  });

  it.each([
    [true, false, 'direct'],
    [false, false, 'human_required'],
    [true, true, 'human_required'],
    [false, true, 'human_required'],
  ] as const)('derives approval from reversible=%s external=%s', (reversible, externalEffect, expected) => {
    expect(approvalClassFor({ reversible, externalEffect })).toBe(expected);
  });

  it('executes a reversible internal tool directly and stores only encrypted payload plus hashes', async () => {
    const { service, repository, taskEffect } = fixture();
    await enable(service, 'tasks.create');
    const result = await service.request({ tenantId: 'tenant-a', companyId: 'company-a', agentId: agentA.id, toolName: 'tasks.create', payload: { title: 'Ligar cliente' }, actorId: 'owner-a', requestId: 'request-task', idempotencyKey: 'tenant-a:task:2' });
    expect(result.status).toBe('completed');
    expect(taskEffect).toHaveBeenCalledOnce();
    expect(JSON.stringify(repository.operations)).not.toContain('Ligar cliente');
    expect(repository.operations[0]?.payloadHash).toMatch(/^[0-9a-f]{64}$/u);
  });

  it('preserves and validates nested payloads and outputs through encrypted canonical storage', async () => {
    const repository = new InMemoryAgentToolRepository();
    const nestedEffect = vi.fn(async (_context, input: { customer: { name: string; address: { city: string } } }) => ({ result: { label: `${input.customer.name}:${input.customer.address.city}` } }));
    const registry = new AgentToolRegistry();
    registry.register({ name: 'internal.nested', title: 'Aninhada', description: 'Contrato aninhado', reversible: true, externalEffect: false, requiredPermission: 'workspace:data:write', inputSchema: z.object({ customer: z.object({ name: z.string(), address: z.object({ city: z.string() }) }) }), outputSchema: z.object({ result: z.object({ label: z.string() }) }), explain: () => 'Executar contrato interno aninhado.', execute: nestedEffect });
    const service = new AgentToolService(repository, new InMemoryAgentExecutionRepository([agentA]), registry, secret);
    await enable(service, 'internal.nested');
    await expect(service.request({ tenantId: 'tenant-a', companyId: 'company-a', agentId: agentA.id, toolName: 'internal.nested', payload: { customer: { name: 'Ana', address: { city: 'Recife' } } }, actorId: 'owner', requestId: 'nested', idempotencyKey: 'tenant-a:nested:1' })).resolves.toMatchObject({ status: 'completed' });
    expect(nestedEffect).toHaveBeenCalledWith(expect.anything(), { customer: { name: 'Ana', address: { city: 'Recife' } } });
    // Procura o valor em claro como aparece em JSON (entre aspas) ou no rótulo: o texto cifrado em base64
    // pode conter "Ana" por acaso e deixava o teste instável no CI.
    expect(JSON.stringify(repository.operations)).not.toMatch(/\\"Ana\\"|\\"Recife\\"|"Ana"|"Recife"|Ana:Recife/u);
    expect(repository.operations[0]?.outputHash).toMatch(/^[0-9a-f]{64}$/u);
  });

  it('approval guard sensitivity: external tool never executes before a human approves it', async () => {
    const { service, messageEffect } = fixture();
    await enable(service, 'whatsapp.send_text');
    const pending = await service.request({ tenantId: 'tenant-a', companyId: 'company-a', agentId: agentA.id, toolName: 'whatsapp.send_text', payload: { to: '5511999999999', text: 'Olá' }, actorId: 'agent-operator', requestId: 'request-message', idempotencyKey: 'tenant-a:message:1' });
    expect(pending).toMatchObject({ status: 'pending_approval', approvalClass: 'human_required' });
    expect(messageEffect).not.toHaveBeenCalled();
    const completed = await service.approve({ tenantId: 'tenant-a', companyId: 'company-a' }, pending.id, 'human-approver', 'approval-request');
    expect(completed).toMatchObject({ status: 'completed', approvedBy: 'human-approver' });
    expect(messageEffect).toHaveBeenCalledOnce();
  });

  it('is idempotent: two requests with the same key produce one external effect', async () => {
    const { service, messageEffect } = fixture();
    await enable(service, 'whatsapp.send_text');
    const input = { tenantId: 'tenant-a', companyId: 'company-a', agentId: agentA.id, toolName: 'whatsapp.send_text', payload: { to: '5511988887777', text: 'Uma vez' }, actorId: 'operator', requestId: 'request-idem', idempotencyKey: 'tenant-a:message:idem' };
    const first = await service.request(input);
    const second = await service.request({ ...input, requestId: 'request-idem-retry' });
    expect(second.id).toBe(first.id);
    await service.approve(input, first.id, 'approver', 'approval-idem');
    const replay = await service.request({ ...input, requestId: 'request-idem-third' });
    expect(replay.status).toBe('completed');
    expect(messageEffect).toHaveBeenCalledOnce();
  });

  it('is idempotent: two task requests with the same key produce one internal effect', async () => {
    const { service, taskEffect } = fixture();
    await enable(service, 'tasks.create');
    const input = { tenantId: 'tenant-a', companyId: 'company-a', agentId: agentA.id, toolName: 'tasks.create', payload: { title: 'Uma tarefa' }, actorId: 'operator', requestId: 'task-idem-1', idempotencyKey: 'tenant-a:task:idem' };
    const first = await service.request(input);
    const replay = await service.request({ ...input, requestId: 'task-idem-2' });
    expect(replay.id).toBe(first.id);
    expect(taskEffect).toHaveBeenCalledOnce();
  });

  it('expires a pending approval when the queue is read and audits the transition', async () => {
    let current = new Date('2026-07-26T10:00:00.000Z');
    const { service, repository, messageEffect } = fixture(() => current);
    await enable(service, 'whatsapp.send_text');
    const pending = await service.request({ tenantId: 'tenant-a', companyId: 'company-a', agentId: agentA.id, toolName: 'whatsapp.send_text', payload: { to: '5511999999999', text: 'Expira' }, actorId: 'operator', requestId: 'expiry-1', idempotencyKey: 'tenant-a:expiry:1' });
    current = new Date('2026-07-26T10:31:00.000Z');
    const queue = await service.list({ tenantId: 'tenant-a', companyId: 'company-a' }, { actorId: 'owner', access: { profileId: 'preset:dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } } });
    expect(queue.find((item) => item.id === pending.id)).toMatchObject({ status: 'expired', errorCode: 'AGENT_TOOL_APPROVAL_EXPIRED' });
    expect(repository.audits).toContainEqual(expect.objectContaining({ operationId: pending.id, action: 'tool.expired', actorId: 'system' }));
    expect(messageEffect).not.toHaveBeenCalled();
  });

  it('blocks hourly limits and audits the rejected boundary', async () => {
    const { service, taskEffect } = fixture();
    await enable(service, 'tasks.create');
    await service.setLimits({ tenantId: 'tenant-a', companyId: 'company-a', agentId: agentA.id, executionsPerHour: 1, costUnitsPerHour: 1, concurrentTools: 1, actorId: 'owner-a', requestId: 'limits-1' });
    await service.request({ tenantId: 'tenant-a', companyId: 'company-a', agentId: agentA.id, toolName: 'tasks.create', payload: { title: 'Primeira' }, actorId: 'owner-a', requestId: 'first', idempotencyKey: 'tenant-a:limit:1' });
    await expect(service.request({ tenantId: 'tenant-a', companyId: 'company-a', agentId: agentA.id, toolName: 'tasks.create', payload: { title: 'Segunda' }, actorId: 'owner-a', requestId: 'second', idempotencyKey: 'tenant-a:limit:2' }))
      .rejects.toMatchObject({ code: 'AGENT_TOOL_LIMIT_EXCEEDED', statusCode: 429 });
    expect(taskEffect).toHaveBeenCalledOnce();
  });

  it('enforces tenant cost and simultaneous-tool limits independently of agent limits', async () => {
    const { service, repository } = fixture();
    await enable(service, 'tasks.create');
    await service.setLimits({ tenantId: 'tenant-a', companyId: 'company-a', executionsPerHour: 10, costUnitsPerHour: 1, concurrentTools: 5, actorId: 'owner-a', requestId: 'tenant-cost' });
    await service.request({ tenantId: 'tenant-a', companyId: 'company-a', agentId: agentA.id, toolName: 'tasks.create', payload: { title: 'Custo' }, actorId: 'owner-a', requestId: 'cost-1', idempotencyKey: 'tenant-a:cost:1' });
    await expect(service.request({ tenantId: 'tenant-a', companyId: 'company-a', agentId: agentA.id, toolName: 'tasks.create', payload: { title: 'Excede custo' }, actorId: 'owner-a', requestId: 'cost-2', idempotencyKey: 'tenant-a:cost:2' }))
      .rejects.toMatchObject({ code: 'AGENT_TOOL_LIMIT_EXCEEDED' });

    const running = repository.operations[0]!;
    repository.operations.splice(0, repository.operations.length, { ...running, id: 'running-other', idempotencyKey: 'running-other', status: 'running', createdAt: new Date() });
    await service.setLimits({ tenantId: 'tenant-a', companyId: 'company-a', executionsPerHour: 10, costUnitsPerHour: 10, concurrentTools: 1, actorId: 'owner-a', requestId: 'tenant-concurrent' });
    await expect(service.request({ tenantId: 'tenant-a', companyId: 'company-a', agentId: agentA.id, toolName: 'tasks.create', payload: { title: 'Excede simultâneo' }, actorId: 'owner-a', requestId: 'concurrent-2', idempotencyKey: 'tenant-a:concurrent:2' }))
      .rejects.toMatchObject({ code: 'AGENT_TOOL_LIMIT_EXCEEDED' });
  });

  it.each([
    ['tenant', 'executionsPerHour'], ['tenant', 'costUnitsPerHour'], ['tenant', 'concurrentTools'],
    ['agent', 'executionsPerHour'], ['agent', 'costUnitsPerHour'], ['agent', 'concurrentTools'],
  ] as const)('isolates the %s %s limit', async (level, boundary) => {
    const { service, repository } = fixture();
    await enable(service, 'tasks.create');
    await service.request({ tenantId: 'tenant-a', companyId: 'company-a', agentId: agentA.id, toolName: 'tasks.create', payload: { title: 'Uso existente' }, actorId: 'owner-a', requestId: 'usage-base', idempotencyKey: `usage:${level}:${boundary}` });
    const existing = repository.operations[0]!;
    repository.operations[0] = {
      ...existing,
      ...(level === 'tenant' ? { agentId: '22222222-2222-4222-8222-222222222222' } : {}),
      ...(boundary === 'costUnitsPerHour' ? { costUnits: 2 } : {}),
      ...(boundary === 'concurrentTools' ? { status: 'running' } : {}),
    };
    const restricted = {
      executionsPerHour: boundary === 'executionsPerHour' ? 1 : 10,
      costUnitsPerHour: boundary === 'costUnitsPerHour' ? 2 : 10,
      concurrentTools: boundary === 'concurrentTools' ? 1 : 10,
    };
    const wide = { executionsPerHour: 10, costUnitsPerHour: 10, concurrentTools: 10 };
    await service.setLimits({ tenantId: 'tenant-a', companyId: 'company-a', ...(level === 'tenant' ? restricted : wide), actorId: 'owner-a', requestId: `limit-tenant:${boundary}` });
    await service.setLimits({ tenantId: 'tenant-a', companyId: 'company-a', agentId: agentA.id, ...(level === 'agent' ? restricted : wide), actorId: 'owner-a', requestId: `limit-agent:${boundary}` });
    await expect(service.request({ tenantId: 'tenant-a', companyId: 'company-a', agentId: agentA.id, toolName: 'tasks.create', payload: { title: 'Bloqueada' }, actorId: 'owner-a', requestId: `blocked:${level}:${boundary}`, idempotencyKey: `blocked:${level}:${boundary}` }))
      .rejects.toMatchObject({ code: 'AGENT_TOOL_LIMIT_EXCEEDED', statusCode: 429 });
  });

  it('resumes only reversible internal failures and refuses uncertain external retries', async () => {
    const { repository } = fixture();
    const registry = new AgentToolRegistry();
    const internalEffect = vi.fn()
      .mockRejectedValueOnce(new Error('temporary'))
      .mockResolvedValueOnce({ done: true });
    const externalEffect = vi.fn(async () => { throw new Error('uncertain'); });
    registry.register({ name: 'internal.retry', title: 'Interna', description: 'Interna', reversible: true, externalEffect: false, requiredPermission: 'workspace:data:write', inputSchema: z.object({}).strict(), outputSchema: z.object({ done: z.literal(true) }), explain: () => 'Interna', execute: internalEffect });
    registry.register({ name: 'external.retry', title: 'Externa', description: 'Externa', reversible: false, externalEffect: true, requiredPermission: 'workspace:data:write', inputSchema: z.object({}).strict(), outputSchema: z.object({ done: z.literal(true) }), explain: () => 'Externa', execute: externalEffect });
    const service = new AgentToolService(repository, new InMemoryAgentExecutionRepository([agentA]), registry, secret);
    await enable(service, 'internal.retry');
    await enable(service, 'external.retry');
    await expect(service.request({ tenantId: 'tenant-a', companyId: 'company-a', agentId: agentA.id, toolName: 'internal.retry', payload: {}, actorId: 'owner', requestId: 'internal-fail', idempotencyKey: 'internal:retry:1' })).rejects.toMatchObject({ code: 'AGENT_TOOL_EXECUTION_FAILED' });
    const internalId = repository.operations.find((item) => item.toolName === 'internal.retry')!.id;
    await expect(service.resume({ tenantId: 'tenant-a', companyId: 'company-a' }, internalId, 'owner', 'internal-resume')).resolves.toMatchObject({ status: 'completed' });
    const pending = await service.request({ tenantId: 'tenant-a', companyId: 'company-a', agentId: agentA.id, toolName: 'external.retry', payload: {}, actorId: 'owner', requestId: 'external-fail', idempotencyKey: 'external:retry:1' });
    await expect(service.approve({ tenantId: 'tenant-a', companyId: 'company-a' }, pending.id, 'approver', 'external-approve')).rejects.toMatchObject({ code: 'AGENT_TOOL_EXECUTION_FAILED' });
    await expect(service.resume({ tenantId: 'tenant-a', companyId: 'company-a' }, pending.id, 'owner', 'external-resume')).rejects.toMatchObject({ code: 'AGENT_TOOL_NOT_RESUMABLE' });
    expect(externalEffect).toHaveBeenCalledOnce();
  });

  it('kill switch immediately aborts a running tool without restart', async () => {
    const { repository } = fixture();
    const registry = new AgentToolRegistry();
    const started = Promise.withResolvers<void>();
    registry.register({
      name: 'internal.wait', title: 'Esperar', description: 'Operação interna cancelável.', reversible: true, externalEffect: false, requiredPermission: 'workspace:data:write',
      inputSchema: z.object({}).strict(), outputSchema: z.object({ done: z.boolean() }).strict(), explain: () => 'Executar operação interna cancelável.',
      execute: async (context) => { started.resolve(); await new Promise((_, reject) => context.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })); return { done: true }; },
    });
    const isolated = new AgentToolService(repository, new InMemoryAgentExecutionRepository([agentA]), registry, secret);
    await isolated.setGrant({ tenantId: 'tenant-a', companyId: 'company-a', agentId: agentA.id, toolName: 'internal.wait', enabled: true, actorId: 'owner', requestId: 'grant-wait' });
    const execution = isolated.request({ tenantId: 'tenant-a', companyId: 'company-a', agentId: agentA.id, toolName: 'internal.wait', payload: {}, actorId: 'owner', requestId: 'wait', idempotencyKey: 'tenant-a:wait:1' });
    await started.promise;
    await isolated.setKillSwitch({ tenantId: 'tenant-a', companyId: 'company-a', disabled: true, reason: 'Interrupção operacional', actorId: 'owner', requestId: 'kill' });
    await expect(execution).rejects.toMatchObject({ code: 'AGENT_TOOL_KILL_SWITCH_ACTIVE' });
    expect(repository.operations.at(-1)?.status).toBe('failed');
  });

  it('propagates the persistent kill switch across service replicas', async () => {
    const repository = new InMemoryAgentToolRepository();
    const registry = new AgentToolRegistry();
    const started = Promise.withResolvers<void>();
    registry.register({ name: 'internal.replica-wait', title: 'Espera', description: 'Espera cancelável', reversible: true, externalEffect: false, requiredPermission: 'workspace:data:write', inputSchema: z.object({}).strict(), outputSchema: z.object({ done: z.boolean() }), explain: () => 'Esperar com cancelamento persistente.', execute: async (context) => { started.resolve(); await new Promise((_, reject) => context.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })); return { done: true }; } });
    const agents = new InMemoryAgentExecutionRepository([agentA]);
    const workerA = new AgentToolService(repository, agents, registry, secret);
    const workerB = new AgentToolService(repository, agents, registry, secret);
    await enable(workerA, 'internal.replica-wait');
    const execution = workerA.request({ tenantId: 'tenant-a', companyId: 'company-a', agentId: agentA.id, toolName: 'internal.replica-wait', payload: {}, actorId: 'owner', requestId: 'replica-run', idempotencyKey: 'tenant-a:replica:1' });
    await started.promise;
    await workerB.setKillSwitch({ tenantId: 'tenant-a', companyId: 'company-a', disabled: true, reason: 'Corte em outra réplica', actorId: 'owner', requestId: 'replica-kill' });
    await expect(execution).rejects.toMatchObject({ code: 'AGENT_TOOL_KILL_SWITCH_ACTIVE' });
    expect(repository.operations.find((item) => item.toolName === 'internal.replica-wait')?.status).toBe('failed');
  });

  it('cancels an in-flight internal execution and keeps the terminal state cancelled', async () => {
    const { repository } = fixture();
    const registry = new AgentToolRegistry();
    const started = Promise.withResolvers<void>();
    registry.register({
      name: 'internal.cancel', title: 'Cancelar', description: 'Operação interna cancelável.', reversible: true, externalEffect: false, requiredPermission: 'workspace:data:write',
      inputSchema: z.object({}).strict(), outputSchema: z.object({ done: z.boolean() }).strict(), explain: () => 'Executar operação interna cancelável.',
      execute: async (context) => { started.resolve(); await new Promise((_, reject) => context.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })); return { done: true }; },
    });
    const service = new AgentToolService(repository, new InMemoryAgentExecutionRepository([agentA]), registry, secret);
    await enable(service, 'internal.cancel');
    const execution = service.request({ tenantId: 'tenant-a', companyId: 'company-a', agentId: agentA.id, toolName: 'internal.cancel', payload: {}, actorId: 'owner', requestId: 'cancel-running', idempotencyKey: 'tenant-a:cancel:1' });
    await started.promise;
    const operation = repository.operations.find((item) => item.toolName === 'internal.cancel')!;
    await expect(service.cancel({ tenantId: 'tenant-a', companyId: 'company-a' }, operation.id, 'owner', 'cancel-action')).resolves.toMatchObject({ status: 'cancelled' });
    await expect(execution).rejects.toMatchObject({ code: 'AGENT_TOOL_CANCELLED' });
    expect(repository.operations.find((item) => item.id === operation.id)?.status).toBe('cancelled');
  });
});

describe('F5 agent tool HTTP contract', () => {
  it('requires authentication, explicit enablement and a human approval for external effects', async () => {
    const { repository, messageEffect } = fixture();
    const scopedAgent = { ...agentA, tenantId: 'tenant_1', companyId: 'company-1' };
    const registry = new AgentToolRegistry();
    registry.register({ name: 'whatsapp.send_text', title: 'WhatsApp', description: 'Efeito externo', reversible: false, externalEffect: true, requiredPermission: 'workspace:data:write', inputSchema: z.object({ to: z.string(), text: z.string() }), outputSchema: z.object({ messageId: z.string(), sent: z.boolean() }), explain: () => 'Enviar mensagem externa.', execute: messageEffect });
    const service = new AgentToolService(repository, new InMemoryAgentExecutionRepository([scopedAgent]), registry, secret);
    const context = await buildTestApp({}, { agentTools: service });
    try {
      const url = `/api/agents/${scopedAgent.id}/tools/whatsapp.send_text`;
      expect((await context.app.inject({ method: 'PUT', url, payload: { enabled: true } })).statusCode).toBe(401);
      const authorization = `Bearer ${await managerToken()}`;
      const denied = await context.app.inject({ method: 'POST', url: `${url}/execute`, headers: { authorization }, payload: { payload: { to: '5511999999999', text: 'Olá' }, idempotencyKey: 'http-message-denied' } });
      expect(denied.statusCode).toBe(403);
      expect(messageEffect).not.toHaveBeenCalled();
      expect((await context.app.inject({ method: 'PUT', url, headers: { authorization }, payload: { enabled: true } })).statusCode).toBe(200);
      const pendingResponse = await context.app.inject({ method: 'POST', url: `${url}/execute`, headers: { authorization }, payload: { payload: { to: '5511999999999', text: 'Olá' }, idempotencyKey: 'http-message-enabled' } });
      expect(pendingResponse.statusCode).toBe(200);
      const operationId = pendingResponse.json().data.id as string;
      expect(pendingResponse.json().data.status).toBe('pending_approval');
      expect(messageEffect).not.toHaveBeenCalled();
      const approved = await context.app.inject({ method: 'POST', url: `/api/agent-tool-operations/${operationId}/approve`, headers: { authorization } });
      expect(approved.statusCode).toBe(200);
      expect(messageEffect).toHaveBeenCalledOnce();
    } finally { await context.close(); }
  });
});

async function managerToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ tenantId: 'tenant_1', role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }] })
    .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject('manager-1').setIssuedAt(now).setExpirationTime(now + 3_600)
    .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}
