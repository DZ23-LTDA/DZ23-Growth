import { describe, expect, it } from 'vitest';

import { SofiaEnterpriseService as SofiaEnterpriseServiceReal } from '../api/src/ai/sofia/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { validEnv } from './helpers/env.js';

import type { SofiaChannelRoute, SofiaMemoryEngine, SofiaMemorySearchInput, SofiaOrchestratorService } from '../api/src/ai/sofia/index.js';
import type { NormalizedWhatsAppInboundEvent } from '../api/src/whatsapp/index.js';

/*
 * F1-FIX17 item 7 (auditoria DeepSeek do FIX14-16): sem o serviço de ações (`allowed` indefinido),
 * o filtro `!allowed || allowed.has(module)` deixava a Sofia consultar TODOS os módulos da
 * memória (financeiro, contratos, documentos). Agora falha fechada: sem saber o que o acesso vê,
 * nenhum módulo é consultado.
 */
class SofiaEnterpriseService extends SofiaEnterpriseServiceReal {
  constructor(...args: ConstructorParameters<typeof SofiaEnterpriseServiceReal>) {
    const [config, orchestrator, memory, llm, multimodal, actions, options] = args;
    super(config, orchestrator, memory, llm, multimodal, actions, { allowWithoutBillingInTest: true, ...options });
  }
}

const route: SofiaChannelRoute = {
  id: 'web_chat:company-1', provider: 'web_chat', channelKey: 'company-1', displayName: 'DZ23 Web Chat',
  tenantId: 'tenant_1', companyId: 'company-1', project: 'dz23-web', qdrantCollection: 'dz23_tenant_1_company-1',
  autoReplyEnabled: true, status: 'active', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
};

describe('F1-FIX17 item 7: memória da Sofia sem o serviço de ações falha fechada', () => {
  it('não consulta nenhum módulo da memória e a resposta não traz memória', async () => {
    const searched: string[] = [];
    const memory = {
      async search(input: SofiaMemorySearchInput) {
        searched.push(input.module);
        return [{ memoryDocumentId: `m-${input.module}`, content: `Memória do módulo ${input.module}`, score: 0.95, source: { type: 'ai-memory', tenantId: route.tenantId, companyId: route.companyId, module: input.module, scope: 'company' }, metadata: {} }];
      },
      async remember() { return { memoryDocumentId: 'm', source: { type: 'ai-memory', tenantId: route.tenantId, module: 'conversations', scope: 'conversation' }, metadata: {} }; },
    } as unknown as SofiaMemoryEngine;
    const prompts: string[] = [];
    const orchestrator = {
      async resolveRoute() { return route; },
      async hasConversationLog() { return false; },
      async logConversation(input: Record<string, unknown>) { return { ...input, id: 'log', createdAt: '', updatedAt: '' }; },
      async enqueueHuman(input: Record<string, unknown>) { return { ...input, id: 'q', createdAt: '', updatedAt: '' }; },
    } as unknown as SofiaOrchestratorService;
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()), orchestrator, memory,
      { async generate(input) { prompts.push(JSON.stringify(input.messages)); return { provider: 'deepseek', text: 'Resposta.' }; } },
    );
    const event = {
      provider: 'web_chat', channel: 'web', channelKey: 'company-1', contactWaId: 'cliente-1',
      messages: [{ messageId: 'msg-1', from: 'cliente-1', type: 'text', text: 'Quais cobranças e contratos temos?' }],
      statuses: [], rawEventHash: 'a'.repeat(64), resolvedRoute: route,
    } as unknown as NormalizedWhatsAppInboundEvent;
    const decision = await service.process({ event, message: event.messages[0]! });
    expect(searched).toEqual([]);
    expect(JSON.stringify(decision) + prompts.join('\n')).not.toContain('Memória do módulo');
  });
});
