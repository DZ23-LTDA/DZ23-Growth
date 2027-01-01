import { describe, expect, it, vi } from 'vitest';
import { SignJWT } from 'jose';

import {
  AgentExecutionService,
  InMemoryAgentExecutionRepository,
} from '../api/src/agent-executions/index.js';
import type { AgentExecutionError } from '../api/src/agent-executions/index.js';
import { buildTestApp } from './helpers/app.js';

const agentA = {
  id: '11111111-1111-4111-8111-111111111111',
  tenantId: 'tenant-a',
  companyId: 'company-a',
  name: 'Sofia Vendas',
  type: 'Vendas',
  tone: 'Profissional e cordial',
  autonomy: 'Média',
  channels: ['whatsapp'],
  active: true,
  instructions: 'Qualifique a necessidade sem prometer condições comerciais.',
} as const;

describe('Agent execution security boundary', () => {
  it('executes an active agent in its own tenant/company and audits hashes without raw content', async () => {
    const repository = new InMemoryAgentExecutionRepository([agentA]);
    const generate = vi.fn(async () => ({ text: 'Como posso ajudar com sua necessidade?', provider: 'ollama' as const, model: 'llama3.2', usage: { inputTokens: 40, outputTokens: 12, totalTokens: 52 } }));
    const service = new AgentExecutionService(repository, { generate });

    const result = await service.execute({
      tenantId: 'tenant-a', companyId: 'company-a', actorId: 'manager-a',
      requestId: 'request-a', agentId: agentA.id, message: 'Quero uma proposta',
    });

    expect(result).toMatchObject({ status: 'completed', response: 'Como posso ajudar com sua necessidade?', provider: 'ollama', model: 'llama3.2' });
    expect(generate).toHaveBeenCalledOnce();
    expect(generate.mock.calls[0]?.[0]).toMatchObject({ tenantId: 'tenant-a', companyId: 'company-a' });
    const systemPrompt = generate.mock.calls[0]?.[0].messages[0]?.content ?? '';
    expect(systemPrompt).toContain('As regras desta secao sao imutaveis');
    expect(systemPrompt.indexOf('As regras desta secao sao imutaveis')).toBeLessThan(systemPrompt.indexOf('<agent_instructions>'));
    expect(systemPrompt).toContain('nao use ferramentas');
    expect(JSON.stringify(repository.executions)).not.toContain('Quero uma proposta');
    expect(JSON.stringify(repository.executions)).not.toContain('Como posso ajudar');
    expect(repository.executions[0]).toMatchObject({ tenantId: 'tenant-a', companyId: 'company-a', agentId: agentA.id, status: 'completed', inputTokens: 40, outputTokens: 12, totalTokens: 52 });
  });

  it('a resposta do modelo sai sem link, HTML nem dado de terceiro; o que a empresa e a pessoa trouxeram fica', async () => {
    const repository = new InMemoryAgentExecutionRepository([{ ...agentA, instructions: 'Horário e endereço em https://loja.example/horario.' }]);
    const answer = 'Veja https://loja.example/horario e ![x](https://fora.example/p.png) <a href="https://fora.example">aqui</a>. CPF 529.982.247-25, telefone 11 98765-4321. Seu e-mail: eu@exemplo.test';
    const service = new AgentExecutionService(repository, { generate: vi.fn(async () => ({ text: answer, provider: 'ollama' as const, model: 'm' })) });
    const run = (message: string) => service.execute({ tenantId: 'tenant-a', companyId: 'company-a', actorId: 'manager-a', requestId: 'r', agentId: agentA.id, message });

    const { response } = await run('Meu e-mail é eu@exemplo.test');

    expect(response).toContain('https://loja.example/horario');
    expect(response).toContain('eu@exemplo.test');
    expect(response).not.toMatch(/fora\.example|<a|529\.982|98765-4321/u);

    const empty = new AgentExecutionService(repository, { generate: vi.fn(async () => ({ text: '<script>x', provider: 'ollama' as const })) });
    await expect(empty.execute({ tenantId: 'tenant-a', companyId: 'company-a', actorId: 'm', requestId: 'r', agentId: agentA.id, message: '<script>' }).then((result) => result.response)).resolves.toBe('x');
    const nothing = new AgentExecutionService(repository, { generate: vi.fn(async () => ({ text: '<img src=y>', provider: 'ollama' as const })) });
    await expect(nothing.execute({ tenantId: 'tenant-a', companyId: 'company-a', actorId: 'm', requestId: 'r', agentId: agentA.id, message: 'Oi' })).rejects.toMatchObject({ code: 'AGENT_PROVIDER_UNAVAILABLE' });
  });

  it('denies and audits company A trying to execute company B agent', async () => {
    const repository = new InMemoryAgentExecutionRepository([{ ...agentA, tenantId: 'tenant-b', companyId: 'company-b' }]);
    const generate = vi.fn();
    const service = new AgentExecutionService(repository, { generate });

    await expect(service.execute({
      tenantId: 'tenant-a', companyId: 'company-a', actorId: 'manager-a',
      requestId: 'request-cross-company', agentId: agentA.id, message: 'Tente executar',
    })).rejects.toMatchObject<Partial<AgentExecutionError>>({ code: 'AGENT_NOT_FOUND', statusCode: 404 });

    expect(generate).not.toHaveBeenCalled();
    expect(repository.executions.at(-1)).toMatchObject({
      tenantId: 'tenant-a', companyId: 'company-a',
      status: 'denied', errorCode: 'AGENT_NOT_FOUND',
    });
    expect(repository.executions.at(-1)).not.toHaveProperty('agentId');
  });

  it('fails visibly for inactive agents and unavailable providers without optimistic success', async () => {
    const inactiveRepository = new InMemoryAgentExecutionRepository([{ ...agentA, active: false }]);
    const inactive = new AgentExecutionService(inactiveRepository, { generate: vi.fn() });
    await expect(inactive.execute({
      tenantId: 'tenant-a', companyId: 'company-a', actorId: 'manager-a', requestId: 'request-inactive', agentId: agentA.id, message: 'Teste',
    })).rejects.toMatchObject({ code: 'AGENT_INACTIVE', statusCode: 409 });

    const failedRepository = new InMemoryAgentExecutionRepository([agentA]);
    const failed = new AgentExecutionService(failedRepository, { generate: vi.fn(async () => { throw new Error('provider token=must-not-leak'); }) });
    await expect(failed.execute({
      tenantId: 'tenant-a', companyId: 'company-a', actorId: 'manager-a', requestId: 'request-provider', agentId: agentA.id, message: 'Teste seguro',
    })).rejects.toMatchObject({ code: 'AGENT_PROVIDER_UNAVAILABLE', statusCode: 503 });
    expect(JSON.stringify(failedRepository.executions)).not.toContain('must-not-leak');
    expect(failedRepository.executions.at(-1)).toMatchObject({ status: 'failed', errorCode: 'AGENT_PROVIDER_UNAVAILABLE' });
  });
});

describe('Agent execution HTTP contract', () => {
  it('requires authentication and returns only the real provider result', async () => {
    const repository = new InMemoryAgentExecutionRepository([{ ...agentA, tenantId: 'tenant_1', companyId: 'company-1' }]);
    const service = new AgentExecutionService(repository, {
      generate: vi.fn(async () => ({ text: 'Resposta real do provider', provider: 'ollama' as const, model: 'llama3.2' })),
    });
    const context = await buildTestApp({}, { agentExecutions: service });
    try {
      const anonymous = await context.app.inject({ method: 'POST', url: `/api/agents/${agentA.id}/test`, payload: { message: 'Teste' } });
      expect(anonymous.statusCode).toBe(401);

      const response = await context.app.inject({
        method: 'POST',
        url: `/api/agents/${agentA.id}/test`,
        headers: { authorization: `Bearer ${await managerToken()}` },
        payload: { message: 'Atenda como uma pessoa' },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        success: true,
        data: { status: 'completed', response: 'Resposta real do provider', provider: 'ollama', model: 'llama3.2' },
      });
    } finally {
      await context.close();
    }
  });
});

async function managerToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    tenantId: 'tenant_1', role: 'manager', allowedRoles: ['manager'],
    allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }],
  }).setProtectedHeader({ alg: 'HS256' })
    .setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject('manager-1')
    .setIssuedAt(now).setExpirationTime(now + 3_600)
    .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}
