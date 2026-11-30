import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import {
  AgentToolRegistry,
  AgentToolService,
  InMemoryAgentExecutionRepository,
  InMemoryAgentToolRepository,
} from '../api/src/agent-executions/index.js';

import type { AgentToolOperation } from '../api/src/agent-executions/agent-tool.types.js';

/*
 * F0-D8e item 1: todas as transições de estado de uma operação de ferramenta são condicionais
 * (WHERE status = esperado). Com várias instâncias da API, a gravação de completed/failed
 * sobrescrevia um cancelled feito por outra instância, e um cancelamento atrasado sobrescrevia
 * um completed. Duas instâncias = dois AgentToolService sobre o MESMO repositório.
 */
const agent = {
  id: '11111111-1111-4111-8111-111111111111', tenantId: 'tenant-a', companyId: 'company-a',
  name: 'Sofia', type: 'Operações', tone: 'Natural', autonomy: 'Média', channels: ['whatsapp'], active: true, instructions: '',
};
const scope = { tenantId: 'tenant-a', companyId: 'company-a' };
const secret = 'agent-tools-test-secret-with-more-than-32-characters';

/** Repositório que permite "congelar" a leitura de uma operação para simular uma instância lenta. */
class SlowReadRepository extends InMemoryAgentToolRepository {
  holdNextRead: Promise<void> | undefined;
  override async findOperation(scopeValue: typeof scope, id: string): Promise<AgentToolOperation | undefined> {
    const snapshot = await super.findOperation(scopeValue, id);
    const copy = snapshot ? { ...snapshot } : undefined;
    const hold = this.holdNextRead;
    this.holdNextRead = undefined;
    if (hold) await hold;
    return copy;
  }
}

function fixture(options: { reversible?: boolean } = {}) {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const execute = vi.fn(async () => { await gate; return { messageId: 'EVO-1', sent: true as const }; });
  const registry = new AgentToolRegistry();
  const external = !options.reversible;
  registry.register({
    name: 'whatsapp.send_text', title: 'Enviar WhatsApp', description: 'Envia mensagem a terceiro.', reversible: !external, externalEffect: external,
    requiredPermission: 'workspace:data:write', inputSchema: z.object({ to: z.string(), text: z.string() }).strict(),
    outputSchema: z.object({ messageId: z.string(), sent: z.literal(true) }).strict(), explain: () => 'Enviar WhatsApp.', execute,
  });
  const repository = new SlowReadRepository();
  const agents = new InMemoryAgentExecutionRepository([agent]);
  const instanceA = new AgentToolService(repository, agents, registry, secret);
  const instanceB = new AgentToolService(repository, agents, registry, secret);
  return { instanceA, instanceB, repository, execute, release };
}

async function pendingOperation(service: AgentToolService, key: string) {
  await service.setGrant({ ...scope, agentId: agent.id, toolName: 'whatsapp.send_text', enabled: true, actorId: 'owner', requestId: 'grant' });
  return service.request({ ...scope, agentId: agent.id, toolName: 'whatsapp.send_text', payload: { to: '5511999999999', text: 'oi' }, actorId: 'owner', requestId: 'req', idempotencyKey: key });
}

function stored(repository: InMemoryAgentToolRepository, id: string) {
  return repository.operations.find((item) => item.id === id);
}

describe('transições condicionais da operação de ferramenta (F0-D8e item 1)', () => {
  it('cancel × run em instâncias diferentes: completed não sobrescreve cancelled; quem roda recebe 409', async () => {
    const { instanceA, instanceB, repository, execute, release } = fixture();
    const pending = await pendingOperation(instanceA, 'tenant-a:wa:cancel-run-1');
    const running = instanceA.approve(scope, pending.id, 'owner', 'approve');
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    expect(stored(repository, pending.id)?.status).toBe('running');

    const cancelled = await instanceB.cancel(scope, pending.id, 'owner', 'cancel');
    expect(cancelled.status).toBe('cancelled');
    release();

    await expect(running).rejects.toMatchObject({ code: 'AGENT_TOOL_CANCELLED', statusCode: 409 });
    expect(stored(repository, pending.id)).toMatchObject({ status: 'cancelled', errorCode: 'AGENT_TOOL_CANCELLED' });
    expect(stored(repository, pending.id)?.outputHash).toBeUndefined();
    expect(repository.audits.filter((item) => item.operationId === pending.id).map((item) => item.action)).not.toContain('tool.completed');
  });

  it('cancel × run quando a ferramenta falha depois do cancelamento: failed não sobrescreve cancelled', async () => {
    let failNow: () => void = () => undefined;
    const failGate = new Promise<void>((resolve) => { failNow = resolve; });
    const { instanceA, instanceB, repository, execute, release } = fixture();
    execute.mockImplementationOnce(async () => { await failGate; throw new Error('provider timeout'); });
    const pending = await pendingOperation(instanceA, 'tenant-a:wa:cancel-run-2');
    // O cancelamento chega enquanto a execução ainda está em running; depois a ferramenta falha.
    const running = instanceA.approve(scope, pending.id, 'owner', 'approve');
    running.catch(() => undefined);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    expect(stored(repository, pending.id)?.status).toBe('running');
    await instanceB.cancel(scope, pending.id, 'owner', 'cancel');
    failNow();
    release();

    await expect(running).rejects.toMatchObject({ code: 'AGENT_TOOL_CANCELLED', statusCode: 409 });
    expect(stored(repository, pending.id)).toMatchObject({ status: 'cancelled', errorCode: 'AGENT_TOOL_CANCELLED' });
  });

  it('cancelamento atrasado não sobrescreve completed: quem cancela recebe 409', async () => {
    const { instanceA, instanceB, repository, release } = fixture();
    const pending = await pendingOperation(instanceA, 'tenant-a:wa:late-cancel');
    let thaw: () => void = () => undefined;
    repository.holdNextRead = new Promise<void>((resolve) => { thaw = resolve; });
    // A instância B lê a operação como pending_approval e fica parada antes de gravar.
    const lateCancel = instanceB.cancel(scope, pending.id, 'owner', 'cancel-late');
    release();
    const completed = await instanceA.approve(scope, pending.id, 'owner', 'approve');
    expect(completed.status).toBe('completed');
    thaw();

    await expect(lateCancel).rejects.toMatchObject({ code: 'AGENT_TOOL_STATE_CHANGED', statusCode: 409 });
    expect(stored(repository, pending.id)?.status).toBe('completed');
  });

  it('dois cancelamentos simultâneos: o segundo devolve o estado cancelado sem nova auditoria', async () => {
    const { instanceA, instanceB, repository } = fixture();
    const pending = await pendingOperation(instanceA, 'tenant-a:wa:double-cancel');
    const results = await Promise.all([instanceA.cancel(scope, pending.id, 'owner', 'c1'), instanceB.cancel(scope, pending.id, 'owner', 'c2')]);
    expect(results.map((item) => item.status)).toEqual(['cancelled', 'cancelled']);
    expect(repository.audits.filter((item) => item.operationId === pending.id && item.action === 'tool.cancelled')).toHaveLength(1);
  });

  it('ramo expirado de approve é condicional: cancelamento concorrente vence e approve recebe 409', async () => {
    let clock = new Date('2026-11-30T10:00:00Z');
    const { repository, release } = fixture();
    release();
    const registry = new AgentToolRegistry();
    registry.register({
      name: 'whatsapp.send_text', title: 'Enviar WhatsApp', description: 'Envia mensagem a terceiro.', reversible: false, externalEffect: true,
      requiredPermission: 'workspace:data:write', inputSchema: z.object({ to: z.string(), text: z.string() }).strict(),
      outputSchema: z.object({ messageId: z.string(), sent: z.literal(true) }).strict(), explain: () => 'Enviar WhatsApp.', execute: async () => ({ messageId: 'x', sent: true as const }),
    });
    const agents = new InMemoryAgentExecutionRepository([agent]);
    const instanceA = new AgentToolService(repository, agents, registry, secret, () => clock);
    const instanceB = new AgentToolService(repository, agents, registry, secret, () => clock);
    const pending = await pendingOperation(instanceA, 'tenant-a:wa:expired-race');
    clock = new Date(clock.getTime() + 31 * 60_000);
    let thaw: () => void = () => undefined;
    repository.holdNextRead = new Promise<void>((resolve) => { thaw = resolve; });
    const approve = instanceA.approve(scope, pending.id, 'owner', 'approve-late');
    await instanceB.cancel(scope, pending.id, 'owner', 'cancel');
    thaw();

    await expect(approve).rejects.toMatchObject({ code: 'AGENT_TOOL_NOT_PENDING', statusCode: 409 });
    expect(stored(repository, pending.id)?.status).toBe('cancelled');
  });

  it('o repositório exige o estado esperado em toda gravação de operação', async () => {
    const { instanceA, repository, release } = fixture({ reversible: true });
    release();
    const spy = vi.spyOn(repository, 'updateOperation');
    const done = await pendingOperation(instanceA, 'tenant-a:wa:direct');
    expect(done.status).toBe('completed');
    // F0-D8f item 1d: valor exato — começar só a partir de approved, concluir só a partir de running.
    expect(spy.mock.calls.map((call) => [call[0].status, call[2]])).toEqual([['running', 'approved'], ['completed', 'running']]);
  });
});

/*
 * F0-D8f item 1 (a, b, c): efeito ocorrido após cancelamento fica registrado; cancel só aborta
 * a execução local depois de vencer a gravação condicional; o poll de 250 ms usa allSettled.
 */
describe('cancelamento × efeito externo (F0-D8f item 1)', () => {
  it('a) completed perde para cancelled depois da ferramenta executar: o efeito ocorrido fica auditado sem mudar o estado', async () => {
    const { instanceA, instanceB, repository, execute, release } = fixture();
    const pending = await pendingOperation(instanceA, 'tenant-a:wa:effect-after-cancel');
    const running = instanceA.approve(scope, pending.id, 'owner', 'approve');
    running.catch(() => undefined);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    await instanceB.cancel(scope, pending.id, 'owner', 'cancel');
    release();

    await expect(running).rejects.toMatchObject({ code: 'AGENT_TOOL_CANCELLED', statusCode: 409 });
    expect(stored(repository, pending.id)).toMatchObject({ status: 'cancelled', errorCode: 'AGENT_TOOL_CANCELLED' });
    expect(stored(repository, pending.id)?.outputHash).toBeUndefined();
    const effect = repository.audits.filter((item) => item.operationId === pending.id && item.action === 'tool.effect_after_cancel');
    expect(effect).toHaveLength(1);
    expect(effect[0]).toMatchObject({ outcome: 'success', errorCode: 'AGENT_TOOL_EFFECT_AFTER_CANCEL', actorId: 'owner', requestId: 'approve' });
    expect(effect[0]?.contentHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(effect[0]?.contentHash).not.toBe(pending.payloadHash);
  });

  it('a) cancelamento local durante a execução com resultado obtido também registra o efeito', async () => {
    const { instanceA, repository, execute, release } = fixture();
    const pending = await pendingOperation(instanceA, 'tenant-a:wa:effect-local-cancel');
    const running = instanceA.approve(scope, pending.id, 'owner', 'approve');
    running.catch(() => undefined);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    await instanceA.cancel(scope, pending.id, 'owner', 'cancel');
    release();

    await expect(running).rejects.toMatchObject({ code: 'AGENT_TOOL_CANCELLED', statusCode: 409 });
    expect(stored(repository, pending.id)?.status).toBe('cancelled');
    expect(repository.audits.filter((item) => item.operationId === pending.id && item.action === 'tool.effect_after_cancel')).toHaveLength(1);
  });

  it('a) sem resultado da ferramenta (falhou) não há registro de efeito ocorrido', async () => {
    let failNow: () => void = () => undefined;
    const failGate = new Promise<void>((resolve) => { failNow = resolve; });
    const { instanceA, instanceB, repository, execute } = fixture();
    execute.mockImplementationOnce(async () => { await failGate; throw new Error('provider timeout'); });
    const pending = await pendingOperation(instanceA, 'tenant-a:wa:no-effect');
    const running = instanceA.approve(scope, pending.id, 'owner', 'approve');
    running.catch(() => undefined);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    await instanceB.cancel(scope, pending.id, 'owner', 'cancel');
    failNow();
    await expect(running).rejects.toMatchObject({ code: 'AGENT_TOOL_CANCELLED' });
    expect(repository.audits.filter((item) => item.action === 'tool.effect_after_cancel')).toHaveLength(0);
  });

  it('b) cancel que perde a gravação condicional não aborta a execução local e responde o estado real', async () => {
    const { instanceA, repository, execute, release } = fixture();
    const pending = await pendingOperation(instanceA, 'tenant-a:wa:cancel-loses');
    const running = instanceA.approve(scope, pending.id, 'owner', 'approve');
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    const signal = (execute.mock.calls[0] as unknown as [{ signal: AbortSignal }])[0].signal;
    // A gravação condicional de cancelled perde (outra instância mudou o estado no meio).
    vi.spyOn(repository, 'updateOperation').mockImplementationOnce(async () => false);
    await expect(instanceA.cancel(scope, pending.id, 'owner', 'cancel')).rejects.toMatchObject({ code: 'AGENT_TOOL_STATE_CHANGED', statusCode: 409 });
    expect(signal.aborted).toBe(false);
    release();
    await expect(running).resolves.toMatchObject({ status: 'completed' });
    expect(stored(repository, pending.id)?.status).toBe('completed');
  });

  it('b) cancel que vence a gravação aborta a execução local com motivo cancelled', async () => {
    const { instanceA, execute, release } = fixture();
    const pending = await pendingOperation(instanceA, 'tenant-a:wa:cancel-wins');
    const running = instanceA.approve(scope, pending.id, 'owner', 'approve');
    running.catch(() => undefined);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    const signal = (execute.mock.calls[0] as unknown as [{ signal: AbortSignal }])[0].signal;
    await instanceA.cancel(scope, pending.id, 'owner', 'cancel');
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toBe('cancelled');
    release();
    await expect(running).rejects.toMatchObject({ code: 'AGENT_TOOL_CANCELLED' });
  });

  it('c) poll: falha ao ler o kill switch não esconde o cancelamento gravado por outra instância; a falha vai para o log sem dados sensíveis', async () => {
    const warn = vi.fn();
    const base = fixture();
    const registry = (base.instanceA as unknown as { registry: AgentToolRegistry }).registry;
    const agents = new InMemoryAgentExecutionRepository([agent]);
    const instanceA = new AgentToolService(base.repository, agents, registry, secret, () => new Date(), { warn });
    const pending = await pendingOperation(instanceA, 'tenant-a:wa:poll-settled');
    const running = instanceA.approve(scope, pending.id, 'owner', 'approve');
    running.catch(() => undefined);
    await vi.waitFor(() => expect(base.execute).toHaveBeenCalledTimes(1));
    const signal = (base.execute.mock.calls[0] as unknown as [{ signal: AbortSignal }])[0].signal;
    // Outra instância gravou cancelled direto no banco (sem AbortController local aqui).
    const row = stored(base.repository, pending.id);
    if (row) row.status = 'cancelled';
    vi.spyOn(base.repository, 'getKillSwitch').mockRejectedValue(new Error('connection reset token=abc'));
    await vi.waitFor(() => expect(signal.aborted).toBe(true), { timeout: 2_000 });
    expect(signal.reason).toBe('cancelled');
    await vi.waitFor(() => expect(warn).toHaveBeenCalled(), { timeout: 2_000 });
    const [fields, message] = warn.mock.calls[0] as [Record<string, unknown>, string];
    expect(message).toMatch(/poll/iu);
    expect(fields).toMatchObject({ operationId: pending.id, read: 'killSwitch' });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('token=abc');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('5511999999999');
    base.release();
    await expect(running).rejects.toMatchObject({ code: 'AGENT_TOOL_CANCELLED' });
  });
});
