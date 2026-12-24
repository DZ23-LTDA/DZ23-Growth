import { describe, expect, it } from 'vitest';

import { createBuiltinAgentToolRegistry } from '../api/src/agent-executions/builtin-agent-tools.js';

import type { DatabaseService } from '../api/src/database/index.js';
import type { FastifyInstance } from 'fastify';

describe('builtin agent tool registry', () => {
  it('publishes real operational tools with explicit safety metadata', () => {
    const registry = createBuiltinAgentToolRegistry(appWithBilling(), {} as DatabaseService);
    const tools = registry.list();

    expect(tools.map((tool) => tool.name)).toEqual([
      'tasks.create',
      'whatsapp.send_text',
      'deals.apply_discount',
      'finance.create_receivable',
      'contracts.create_draft',
      'documents.create_draft',
      'automations.set_enabled',
      // F7-C5
      'opportunities.create',
      'quotes.create',
      'reminders.create',
      'charges.create',
      'messages.send_template',
    ]);
    expect(tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'whatsapp.send_text', externalEffect: true, riskLevel: 'high' }),
      expect.objectContaining({ name: 'deals.apply_discount', reversible: false, riskLevel: 'high' }),
      expect.objectContaining({ name: 'finance.create_receivable', reversible: false, riskLevel: 'high' }),
      expect.objectContaining({ name: 'contracts.create_draft', reversible: false, riskLevel: 'high' }),
      expect.objectContaining({ name: 'documents.create_draft', reversible: false, riskLevel: 'medium' }),
      expect.objectContaining({ name: 'automations.set_enabled', reversible: false, riskLevel: 'high' }),
    ]));
    expect(tools.every((tool) => typeof tool.impact === 'string' && tool.impact.length > 0)).toBe(true);
  });

  it('rejects malformed identifiers and out-of-policy inputs before execution', () => {
    const registry = createBuiltinAgentToolRegistry(appWithBilling(), {} as DatabaseService);

    expect(() => registry.get('deals.apply_discount').inputSchema.parse({ dealId: crypto.randomUUID(), discountPercent: 31, reason: 'fora da política' })).toThrow();
    expect(() => registry.get('finance.create_receivable').inputSchema.parse({ customerId: 'c1', customerName: 'Cliente', amount: -1, dueDate: '2026-08-01', description: 'Mensalidade' })).toThrow();
    expect(() => registry.get('contracts.create_draft').inputSchema.parse({ title: 'Contrato', customerId: 'c1', content: 'curto' })).toThrow();
    expect(() => registry.get('documents.create_draft').inputSchema.parse({ title: 'Proposta', kind: 'invoice', content: 'Texto' })).toThrow();
    expect(() => registry.get('automations.set_enabled').inputSchema.parse({ automationId: 'invalid', enabled: true, reason: 'ativar agora' })).toThrow();
  });
});

function appWithBilling(): FastifyInstance {
  return { billing: { features: { requireFeature: async () => ({}) } } } as unknown as FastifyInstance;
}
