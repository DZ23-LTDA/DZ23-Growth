import { describe, expect, it, vi } from 'vitest';
import { InboxIntelligenceService } from '../api/src/omnichannel/index.js';

const scope = { tenantId: 'tenant-a', companyId: 'company-a' };
describe('Sofia canonical Inbox intelligence', () => {
  it('searches only the owning scope and returns a suggestion without executing effects', async () => {
    const search = { search: vi.fn(async () => [{ domain: 'finance', recordId: 'receivable-1', label: 'Título vencido' }]) };
    const audit = { record: vi.fn(async () => undefined) };
    const result = await new InboxIntelligenceService(search, audit).analyze({ scope, conversationId: 'conversation-1', actorId: 'sofia', text: 'Problema urgente no pagamento' });
    expect(search.search).toHaveBeenCalledWith(scope, 'Problema urgente no pagamento', ['finance']);
    expect(result).toMatchObject({ intent: 'finance', urgency: 'high', sentiment: 'negative', action: 'suggest', approvalRequired: false, contextStatus: 'available' });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ scope, inputHash: expect.stringMatching(/^[a-f0-9]{64}$/u) }));
  });

  it('falls back without inventing context when tenant search is unavailable', async () => {
    const service = new InboxIntelligenceService({ search: async () => { throw new Error('offline'); } }, { record: async () => undefined });
    await expect(service.analyze({ scope, conversationId: 'conversation-1', actorId: 'sofia', text: 'Problema no pagamento' }))
      .resolves.toMatchObject({ contextStatus: 'unavailable', contextReferences: [], action: 'suggest' });
  });

  it('a resposta sugerida, que a pessoa manda ao cliente, não leva o código do assunto (PONTOS-W2)', async () => {
    const service = new InboxIntelligenceService({ search: async () => [] }, { record: async () => undefined });
    const replies = await Promise.all(['Qual o prazo de entrega?', 'Quero pagar com boleto', 'Preciso da nota fiscal', 'Quero comprar', 'Tive um erro']
      .map(async (text) => await service.analyze({ scope, conversationId: 'conversation-1', actorId: 'sofia', text })));
    expect(replies.map((reply) => reply.intent)).toEqual(['operations', 'finance', 'fiscal', 'sales', 'support']);
    expect(new Set(replies.map((reply) => reply.suggestedReply)).size).toBe(5);
    for (const reply of replies) expect(reply.suggestedReply).not.toMatch(/\b(operations|finance|sales|support)\b/u);
  });

  it('requires approval for sensitive actions and never performs them', async () => {
    const service = new InboxIntelligenceService({ search: async () => [] }, { record: async () => undefined });
    await expect(service.analyze({ scope, conversationId: 'conversation-1', actorId: 'sofia', text: 'Cancele a nota fiscal agora' }))
      .resolves.toMatchObject({ intent: 'fiscal', approvalRequired: true, action: 'suggest', reasonCode: 'SOFIA_INBOX_APPROVAL_REQUIRED' });
  });

  it('hands critical and explicitly requested conversations to humans', async () => {
    const service = new InboxIntelligenceService({ search: async () => [] }, { record: async () => undefined });
    await expect(service.analyze({ scope, conversationId: 'conversation-1', actorId: 'sofia', text: 'Emergência, preciso de atendente humano' }))
      .resolves.toMatchObject({ urgency: 'critical', action: 'handoff', reasonCode: 'SOFIA_INBOX_HUMAN_HANDOFF' });
  });

  it('logs hashes and classifications without message content', async () => {
    const info = vi.fn(); const secret = 'meu segredo privado';
    const service = new InboxIntelligenceService({ search: async () => [] }, { record: async () => undefined }, { info });
    await service.analyze({ scope, conversationId: 'conversation-1', actorId: 'sofia', text: secret });
    expect(JSON.stringify(info.mock.calls)).not.toContain(secret);
    expect(JSON.stringify(info.mock.calls)).toContain('inputHash');
  });
});
