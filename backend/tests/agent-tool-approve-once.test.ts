import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import {
  AgentToolRegistry,
  AgentToolService,
  InMemoryAgentExecutionRepository,
  InMemoryAgentToolRepository,
} from '../api/src/agent-executions/index.js';

/*
 * F0-D8d item 9: a ferramenta whatsapp.send_text chama o provedor direto (sem fila). Não há
 * retry automático (resume recusa ação externa; request repete pela chave de idempotência),
 * mas duas aprovações simultâneas da MESMA operação executavam o efeito duas vezes. A
 * transição pending_approval → approved → running agora é condicional: só uma executa.
 */
const agent = {
  id: '11111111-1111-4111-8111-111111111111', tenantId: 'tenant-a', companyId: 'company-a',
  name: 'Sofia', type: 'Operações', tone: 'Natural', autonomy: 'Média', channels: ['whatsapp'], active: true, instructions: '',
};
const scope = { tenantId: 'tenant-a', companyId: 'company-a' };

function fixture() {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const send = vi.fn(async () => { await gate; return { messageId: 'EVO-1', sent: true as const }; });
  const registry = new AgentToolRegistry();
  registry.register({
    name: 'whatsapp.send_text', title: 'Enviar WhatsApp', description: 'Envia mensagem a terceiro.', reversible: false, externalEffect: true,
    requiredPermission: 'workspace:data:write', inputSchema: z.object({ to: z.string(), text: z.string() }).strict(),
    outputSchema: z.object({ messageId: z.string(), sent: z.literal(true) }).strict(), explain: () => 'Enviar WhatsApp.', execute: send,
  });
  const repository = new InMemoryAgentToolRepository();
  const service = new AgentToolService(repository, new InMemoryAgentExecutionRepository([agent]), registry, 'agent-tools-test-secret-with-more-than-32-characters');
  return { service, repository, send, release };
}

describe('aprovação de ferramenta externa executa no máximo uma vez (F0-D8d item 9)', () => {
  it('duas aprovações simultâneas: o efeito roda uma vez; a outra recebe 409', async () => {
    const { service, send, release } = fixture();
    await service.setGrant({ ...scope, agentId: agent.id, toolName: 'whatsapp.send_text', enabled: true, actorId: 'owner', requestId: 'grant' });
    const pending = await service.request({ ...scope, agentId: agent.id, toolName: 'whatsapp.send_text', payload: { to: '5511999999999', text: 'oi' }, actorId: 'owner', requestId: 'req', idempotencyKey: 'tenant-a:wa:approve-once' });
    expect(pending.status).toBe('pending_approval');
    const settled = Promise.allSettled([service.approve(scope, pending.id, 'owner', 'approve-1'), service.approve(scope, pending.id, 'owner', 'approve-2')]);
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    release();
    const results = await settled;
    expect(send).toHaveBeenCalledTimes(1);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: { code: 'AGENT_TOOL_NOT_PENDING', statusCode: 409 } });
  });

  it('operação com falha de ação externa não é retomada (sem reenvio automático)', async () => {
    const { service, repository, send, release } = fixture();
    release();
    send.mockRejectedValueOnce(new Error('timeout'));
    await service.setGrant({ ...scope, agentId: agent.id, toolName: 'whatsapp.send_text', enabled: true, actorId: 'owner', requestId: 'grant' });
    const pending = await service.request({ ...scope, agentId: agent.id, toolName: 'whatsapp.send_text', payload: { to: '5511999999999', text: 'oi' }, actorId: 'owner', requestId: 'req', idempotencyKey: 'tenant-a:wa:failed-once' });
    await expect(service.approve(scope, pending.id, 'owner', 'approve')).rejects.toBeDefined();
    expect(repository.operations.find((item) => item.id === pending.id)?.status).toBe('failed');
    await expect(service.resume(scope, pending.id, 'owner', 'resume')).rejects.toMatchObject({ code: 'AGENT_TOOL_NOT_RESUMABLE' });
    await expect(service.approve(scope, pending.id, 'owner', 'approve-again')).rejects.toMatchObject({ code: 'AGENT_TOOL_NOT_PENDING' });
    // Mesma chave de idempotência devolve a operação existente, sem novo envio.
    await service.request({ ...scope, agentId: agent.id, toolName: 'whatsapp.send_text', payload: { to: '5511999999999', text: 'oi' }, actorId: 'owner', requestId: 'req2', idempotencyKey: 'tenant-a:wa:failed-once' });
    expect(send).toHaveBeenCalledTimes(1);
  });
});
