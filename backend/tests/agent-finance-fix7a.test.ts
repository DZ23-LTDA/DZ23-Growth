import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { agentFinanceAuditWriter, ledgerAgentReceivables } from '../api/src/agent-executions/agent-finance.js';
import {
  AgentToolRegistry,
  AgentToolService,
  InMemoryAgentExecutionRepository,
  InMemoryAgentToolRepository,
} from '../api/src/agent-executions/index.js';
import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, inMemoryFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AgentToolContext } from '../api/src/agent-executions/agent-tool.types.js';
import type { AuditSink } from '../api/src/audit-trail/index.js';

/*
 * F3-FIX7a (auditoria Qwen complementar da onda 6, agent-finance.ts):
 *   - item 3 (MÉDIO): a ferramenta `finance.create_receivable` lançava no razão com `access: 'system'` sem
 *     conferir o perfil de quem executa. Agora exige o perfil (sem ele: 403 ACCESS_CONTEXT_REQUIRED) e decide com
 *     ele, como as telas: `finance_receivables.create` no título que nasce (dono = quem executa, sem conta e sem
 *     centro de custo) — sem a ação, 403; perfil limitado por conta/centro de custo, 403 (o título nasceria fora do
 *     escopo dele); "só os seus" passa (o dono é ele). O serviço de ferramentas passa o perfil de quem aprova/executa.
 *   - item 4 (BAIXO): com transação e sink sem `recordInTransaction`, a trilha ia fora da transação. Agora falha
 *     fechada (503 AGENT_TOOL_AUDIT_UNAVAILABLE) sem gravar nada fora dela.
 */
const SCOPE = { tenantId: 'tenant-agente', companyId: 'company-agente' };
const CUSTOMER = '00000000-0000-4000-8000-0000000000c1';
const RECEIVABLE = { customerId: CUSTOMER, customerName: 'Cliente', amount: 150, dueDate: '2026-12-20', description: 'Mensalidade' };

function profile(overrides: Partial<EffectiveAccess> = {}): EffectiveAccess {
  return {
    profileId: 'perfil-teste', profileName: 'Teste', isOwner: false,
    grants: [{ resource: 'finance_receivables', actions: ['view', 'create'], ownOnly: false }],
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
    ...overrides,
  };
}

function context(access?: EffectiveAccess): AgentToolContext {
  return {
    ...SCOPE, agentId: 'agent-financeiro', actorId: 'user-aprovador', requestId: 'req-1', executionId: 'exec-1', idempotencyKey: 'idem-1',
    signal: new AbortController().signal, ...(access ? { access } : {}),
  } as AgentToolContext;
}

function setup() {
  const setupRepo = new InMemoryFinanceSetupRepository();
  const ledgerRepo = new InMemoryFinanceLedgerRepository({ setup: setupRepo });
  const parties = new InMemoryFinancePartyReader();
  parties.add(SCOPE, { id: CUSTOMER, kind: 'pj', documentKind: 'cnpj' });
  const recorded: unknown[] = [];
  const sink = { record: async (_request: unknown, event: unknown) => { recorded.push(event); } } as unknown as AuditSink;
  const finance = ledgerAgentReceivables({
    ledger: (ctx) => new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger: ledgerRepo, setup: setupRepo, parties, audit: agentFinanceAuditWriter(() => sink, ctx) })),
    setup: setupRepo,
    parties,
    transaction: (_scope, work) => work(undefined),
    provision: async (_tx, scope) => setupRepo.provisionDefaults(scope),
  });
  const entries = () => ledgerRepo.listEntries(undefined, SCOPE, {});
  return { finance, entries, recorded };
}

describe('F3-FIX7a item 3: finance.create_receivable decide com o perfil de quem executa', () => {
  it('sem perfil de acesso: 403 ACCESS_CONTEXT_REQUIRED e nada lançado', async () => {
    const { finance, entries } = setup();
    await expect(finance.create(context(), RECEIVABLE)).rejects.toMatchObject({ code: 'ACCESS_CONTEXT_REQUIRED', statusCode: 403 });
    expect(await entries()).toEqual([]);
  });

  it('sem finance_receivables.create: 403 ACCESS_ACTION_DENIED e nada lançado', async () => {
    const { finance, entries } = setup();
    const access = profile({ grants: [{ resource: 'finance_receivables', actions: ['view'], ownOnly: false }] });
    await expect(finance.create(context(access), RECEIVABLE)).rejects.toMatchObject({ code: 'ACCESS_ACTION_DENIED', statusCode: 403 });
    expect(await entries()).toEqual([]);
  });

  it('perfil limitado por centro de custo ou conta: 403 ACCESS_SCOPE_DENIED (o título nasceria fora do escopo) e nada lançado', async () => {
    const { finance, entries } = setup();
    await expect(finance.create(context(profile({ scopes: { bankAccountIds: 'all', costCenterIds: ['cc-1'] } })), RECEIVABLE))
      .rejects.toMatchObject({ code: 'ACCESS_SCOPE_DENIED', statusCode: 403 });
    await expect(finance.create(context(profile({ scopes: { bankAccountIds: ['conta-1'], costCenterIds: 'all' } })), RECEIVABLE))
      .rejects.toMatchObject({ code: 'ACCESS_SCOPE_DENIED', statusCode: 403 });
    expect(await entries()).toEqual([]);
  });

  it('"só os seus" passa (o dono do título é quem executa); o dono da empresa também', async () => {
    const own = setup();
    const created = await own.finance.create(context(profile({ grants: [{ resource: 'finance_receivables', actions: ['create'], ownOnly: true }] })), RECEIVABLE);
    expect(created).toMatchObject({ replayed: false });
    const owner = setup();
    await expect(owner.finance.create(context(profile({ isOwner: true, grants: [] })), RECEIVABLE)).resolves.toMatchObject({ replayed: false });
  });

  it('o serviço de ferramentas entrega à execução o perfil de quem aprova', async () => {
    const seen: Array<EffectiveAccess | undefined> = [];
    const registry = new AgentToolRegistry();
    registry.register({
      name: 'teste.perfil', title: 'Teste', description: 'Lê o perfil da execução.', reversible: false, externalEffect: false, riskLevel: 'high',
      requiredPermission: 'workspace:data:write', inputSchema: z.object({}).strict(), outputSchema: z.object({ ok: z.literal(true) }).strict(),
      explain: () => 'Teste.', execute: async (ctx) => { seen.push(ctx.access); return { ok: true as const }; },
    });
    const agent = { id: '11111111-1111-4111-8111-111111111111', tenantId: 'tenant-a', companyId: 'company-a', name: 'Sofia', type: 'Operações', tone: 'Natural',
      autonomy: 'Média', channels: ['whatsapp'], active: true, instructions: '' };
    const scope = { tenantId: 'tenant-a', companyId: 'company-a' };
    const service = new AgentToolService(new InMemoryAgentToolRepository(), new InMemoryAgentExecutionRepository([agent]), registry, 'agent-tools-test-secret-with-more-than-32-characters');
    await service.setGrant({ ...scope, agentId: agent.id, toolName: 'teste.perfil', enabled: true, actorId: 'owner', requestId: 'grant' });
    const pending = await service.request({ ...scope, agentId: agent.id, toolName: 'teste.perfil', payload: {}, actorId: 'pedinte', requestId: 'req', idempotencyKey: 'tenant-a:perfil:1', access: profile() });
    expect(pending.status).toBe('pending_approval');
    const approver = profile({ profileId: 'perfil-aprovador' });
    await service.approve(scope, pending.id, 'aprovador', 'approve', approver);
    expect(seen).toEqual([approver]);
  });
});

describe('F3-FIX7a item 4: trilha do agente nunca fora da transação do lançamento', () => {
  it('com transação e sink sem recordInTransaction: 503 AGENT_TOOL_AUDIT_UNAVAILABLE e nada gravado fora dela', async () => {
    const record = vi.fn(async () => undefined);
    const writer = agentFinanceAuditWriter<object>(() => ({ record } as unknown as AuditSink), context(profile()));
    await expect(writer({ action: 'finance.document.create', resource: 'fin_documents', recordId: 'd-1', summary: 'teste' } as never, {}, { actorId: 'agent', access: 'system', via: 'agente' }))
      .rejects.toMatchObject({ code: 'AGENT_TOOL_AUDIT_UNAVAILABLE', statusCode: 503 });
    expect(record).not.toHaveBeenCalled();
  });

  it('sem transação (memória): grava direto, como antes', async () => {
    const record = vi.fn(async () => undefined);
    const writer = agentFinanceAuditWriter<undefined>(() => ({ record } as unknown as AuditSink), context(profile()));
    await writer({ action: 'finance.document.create', resource: 'fin_documents', recordId: 'd-1', summary: 'teste' } as never, undefined, { actorId: 'agent', access: 'system', via: 'agente' });
    expect(record).toHaveBeenCalledOnce();
  });
});
