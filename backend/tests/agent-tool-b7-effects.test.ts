import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import {
  AgentToolRegistry,
  AgentToolService,
  InMemoryAgentExecutionRepository,
  InMemoryAgentToolRepository,
} from '../api/src/agent-executions/index.js';

/*
 * F0-B7 (auditorias Qwen e DeepSeek da D8f):
 *   1. kill switch + cancelamento simultâneos, ou kill switch sozinho depois do efeito: o efeito
 *      externo já ocorreu e o resultado não foi registrado — grava tool.effect_after_cancel;
 *   2. falha do outputSchema depois que a ferramenta executou: idem (o efeito ocorreu);
 *   3. o poll do kill switch tem .catch depois do allSettled: um erro no próprio .then (não nas
 *      leituras) não vira unhandledRejection, que derrubaria a API.
 */
const agent = {
  id: '11111111-1111-4111-8111-111111111111', tenantId: 'tenant-a', companyId: 'company-a',
  name: 'Sofia', type: 'Operações', tone: 'Natural', autonomy: 'Média', channels: ['whatsapp'], active: true, instructions: '',
};
const scope = { tenantId: 'tenant-a', companyId: 'company-a' };
const secret = 'agent-tools-test-secret-with-more-than-32-characters';

function fixture(options: { output?: unknown; repository?: InMemoryAgentToolRepository; logger?: { warn: (...args: unknown[]) => void } } = {}) {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const execute = vi.fn(async () => { await gate; return (options.output ?? { messageId: 'EVO-1', sent: true }) as { messageId: string; sent: true }; });
  const registry = new AgentToolRegistry();
  registry.register({
    name: 'whatsapp.send_text', title: 'Enviar WhatsApp', description: 'Envia mensagem a terceiro.', reversible: false, externalEffect: true,
    requiredPermission: 'workspace:data:write', inputSchema: z.object({ to: z.string(), text: z.string() }).strict(),
    outputSchema: z.object({ messageId: z.string(), sent: z.literal(true) }).strict(), explain: () => 'Enviar WhatsApp.', execute,
  });
  const repository = options.repository ?? new InMemoryAgentToolRepository();
  const agents = new InMemoryAgentExecutionRepository([agent]);
  const instanceA = new AgentToolService(repository, agents, registry, secret, () => new Date(), options.logger as never);
  const instanceB = new AgentToolService(repository, agents, registry, secret);
  return { instanceA, instanceB, repository, execute, release };
}

async function pendingOperation(service: AgentToolService, key: string) {
  await service.setGrant({ ...scope, agentId: agent.id, toolName: 'whatsapp.send_text', enabled: true, actorId: 'owner', requestId: 'grant' });
  return service.request({ ...scope, agentId: agent.id, toolName: 'whatsapp.send_text', payload: { to: '5511999999999', text: 'oi' }, actorId: 'owner', requestId: 'req', idempotencyKey: key });
}

function effects(repository: InMemoryAgentToolRepository, id: string) {
  return repository.audits.filter((item) => item.operationId === id && item.action === 'tool.effect_after_cancel');
}

describe('efeito ocorrido sem resultado registrado (F0-B7)', () => {
  it('kill switch e cancelamento simultâneos durante a execução gravam o efeito ocorrido', async () => {
    const { instanceA, instanceB, repository, execute, release } = fixture();
    const pending = await pendingOperation(instanceA, 'tenant-a:wa:b7-kill-cancel');
    const running = instanceA.approve(scope, pending.id, 'owner', 'approve');
    running.catch(() => undefined);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    await instanceA.setKillSwitch({ ...scope, disabled: true, reason: 'incidente', actorId: 'owner', requestId: 'kill' });
    await instanceB.cancel(scope, pending.id, 'owner', 'cancel');
    release();

    await expect(running).rejects.toMatchObject({ statusCode: 409 });
    expect(effects(repository, pending.id)).toHaveLength(1);
    expect(effects(repository, pending.id)[0]?.contentHash).toMatch(/^[0-9a-f]{64}$/u);
  });

  it('kill switch sozinho depois do efeito grava o efeito ocorrido e responde kill switch', async () => {
    const { instanceA, repository, execute, release } = fixture();
    const pending = await pendingOperation(instanceA, 'tenant-a:wa:b7-kill-only');
    const running = instanceA.approve(scope, pending.id, 'owner', 'approve');
    running.catch(() => undefined);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    await instanceA.setKillSwitch({ ...scope, disabled: true, reason: 'incidente', actorId: 'owner', requestId: 'kill' });
    release();

    await expect(running).rejects.toMatchObject({ code: 'AGENT_TOOL_KILL_SWITCH_ACTIVE', statusCode: 409 });
    expect(effects(repository, pending.id)).toHaveLength(1);
  });

  it('resultado fora do outputSchema depois de executar grava o efeito ocorrido', async () => {
    const { instanceA, repository, execute, release } = fixture({ output: { messageId: 42, sent: 'talvez' } });
    const pending = await pendingOperation(instanceA, 'tenant-a:wa:b7-bad-output');
    const running = instanceA.approve(scope, pending.id, 'owner', 'approve');
    running.catch(() => undefined);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    release();

    await expect(running).rejects.toMatchObject({ statusCode: 502 });
    expect(effects(repository, pending.id)).toHaveLength(1);
  });

  it('sem execução concluída (a ferramenta lançou erro) continua sem registro de efeito', async () => {
    const registry = new AgentToolRegistry();
    registry.register({
      name: 'whatsapp.send_text', title: 'Enviar WhatsApp', description: 'Envia mensagem a terceiro.', reversible: false, externalEffect: true,
      requiredPermission: 'workspace:data:write', inputSchema: z.object({ to: z.string(), text: z.string() }).strict(),
      outputSchema: z.object({ messageId: z.string(), sent: z.literal(true) }).strict(), explain: () => 'Enviar WhatsApp.',
      execute: async () => { throw new Error('provedor fora do ar'); },
    });
    const repository = new InMemoryAgentToolRepository();
    const service = new AgentToolService(repository, new InMemoryAgentExecutionRepository([agent]), registry, secret);
    const pending = await pendingOperation(service, 'tenant-a:wa:b7-tool-error');
    await expect(service.approve(scope, pending.id, 'owner', 'approve')).rejects.toMatchObject({ statusCode: 502 });
    expect(effects(repository, pending.id)).toHaveLength(0);
  });
});

describe('poll do kill switch sem rejeição solta (F0-B7)', () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  afterEach(() => { process.off('unhandledRejection', onUnhandled); });

  it('erro dentro do tratamento do resultado vai para o log, não para unhandledRejection', async () => {
    process.on('unhandledRejection', onUnhandled);
    class ExplodingStateRepository extends InMemoryAgentToolRepository {
      explode = false;
      override async getKillSwitch(scopeValue: typeof scope) {
        // Ligado só depois que a ferramenta começou: o estado devolvido ao poll explode ao ser inspecionado.
        if (this.explode) return { get disabled(): boolean { throw new Error('estado corrompido'); } } as never;
        return super.getKillSwitch(scopeValue);
      }
    }
    const warn = vi.fn();
    const repository = new ExplodingStateRepository();
    const { instanceA, execute, release } = fixture({ repository, logger: { warn } });
    const pending = await pendingOperation(instanceA, 'tenant-a:wa:b7-poll-catch');
    const running = instanceA.approve(scope, pending.id, 'owner', 'approve');
    running.catch(() => undefined);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    repository.explode = true;
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.objectContaining({ read: 'poll' }), expect.any(String)), { timeout: 2_000 });
    release();
    await running.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(unhandled).toEqual([]);
  });
});
