import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { AgentToolRegistry, AgentToolService, InMemoryAgentExecutionRepository } from '../../api/src/agent-executions/index.js';

import type { EffectiveAccess } from '../../api/src/access-control/access.types.js';
import type { AccessTarget } from '../../api/src/access-control/access-policy.js';
import type { AgentToolOperation, AgentToolRepository, AgentToolScope } from '../../api/src/agent-executions/index.js';

/*
 * F2-H2: peças comuns dos testes das operações da Sofia (unidade e Postgres real). Ferramentas de
 * teste tipadas (sem `as never` nem registro com fallback permissivo): uma toca um registro com dono
 * (decide com ele, como `deals.apply_discount`) e outra não toca registro; as duas exigem aprovação
 * humana (ficam pendentes ao pedir) e agem em `sales.edit`.
 */
const all = { bankAccountIds: 'all', costCenterIds: 'all' } as const;

/** A Sofia "só os seus"; vendas "todos". */
export const sofiaOwnOnly: EffectiveAccess = {
  profileId: 'p-sofia-propria', profileName: 'Sofia só as próprias', isOwner: false, scopes: all,
  grants: [
    { resource: 'sofia', actions: ['view', 'create', 'approve'], ownOnly: true },
    { resource: 'sales', actions: ['view', 'create', 'edit'], ownOnly: false },
  ],
};

/** A Sofia "todos"; vendas "só os seus". */
export const sellerApprover: EffectiveAccess = {
  profileId: 'p-vendedor-aprovador', profileName: 'Vendedor aprovador', isOwner: false, scopes: all,
  grants: [
    { resource: 'sofia', actions: ['view', 'create', 'approve'], ownOnly: false },
    { resource: 'sales', actions: ['view', 'create', 'edit'], ownOnly: true },
  ],
};

/** Vê e aprova tudo, sem ser dono. */
export const manager: EffectiveAccess = {
  profileId: 'p-gerente', profileName: 'Gerente', isOwner: false, scopes: all,
  grants: [
    { resource: 'sofia', actions: ['view', 'create', 'approve'], ownOnly: false },
    { resource: 'sales', actions: ['view', 'create', 'edit'], ownOnly: false },
  ],
};

/** Donos dos registros de teste; `failReads` simula o banco fora na leitura do registro. */
export class TestRecordOwners {
  readonly owners = new Map<string, string>();
  failReads = false;

  add(ownerId: string): string {
    const id = randomUUID();
    this.owners.set(id, ownerId);
    return id;
  }

  target(recordId: string): AccessTarget | undefined {
    if (this.failReads) throw new Error('conexão perdida');
    const ownerId = this.owners.get(recordId);
    return ownerId === undefined ? undefined : { resource: 'sales', action: 'edit', record: { ownerId, bankAccountId: null, costCenterId: null } };
  }
}

export const RECORD_TOOL = 'teste.registro';
export const PLAIN_TOOL = 'teste.sem_registro';

export function buildTestRegistry(records: TestRecordOwners): AgentToolRegistry {
  const registry = new AgentToolRegistry();
  registry.register({
    name: RECORD_TOOL,
    title: 'Ferramenta de teste com registro',
    description: 'Mexe num registro com dono (teste).',
    reversible: false,
    externalEffect: false,
    requiredPermission: 'workspace:data:write',
    accessTarget: { resource: 'sales', action: 'edit' },
    inputSchema: z.object({ recordId: z.string().uuid() }).strict(),
    outputSchema: z.object({ ok: z.literal(true) }).strict(),
    recordAccessTarget: async (_scope, input) => records.target(input.recordId),
    recordAccessTargets: async (_scope, inputs) => inputs.map((input) => records.target(input.recordId)),
    explain: () => 'Mexer num registro de teste.',
    execute: async () => ({ ok: true as const }),
  });
  registry.register({
    name: PLAIN_TOOL,
    title: 'Ferramenta de teste sem registro',
    description: 'Não toca registro (teste).',
    reversible: false,
    externalEffect: false,
    requiredPermission: 'workspace:data:write',
    accessTarget: { resource: 'sales', action: 'edit' },
    inputSchema: z.object({ note: z.string().min(1) }).strict(),
    outputSchema: z.object({ ok: z.literal(true) }).strict(),
    explain: () => 'Ação de teste sem registro.',
    execute: async () => ({ ok: true as const }),
  });
  return registry;
}

export const TEST_AGENT_ID = '22222222-2222-4222-8222-222222222222';

/** Serviço com as ferramentas de teste ligadas e limites altos (o teste não esbarra na cota). */
export async function buildTestAgentToolService(
  repository: AgentToolRepository,
  scope: AgentToolScope,
  records: TestRecordOwners,
  now: () => Date = () => new Date(),
): Promise<AgentToolService> {
  const agent = { id: TEST_AGENT_ID, ...scope, name: 'Sofia', type: 'Operações', tone: 'Natural', autonomy: 'Média', channels: ['whatsapp'], active: true, instructions: '' };
  const service = new AgentToolService(repository, new InMemoryAgentExecutionRepository([agent]), buildTestRegistry(records), 'agent-tools-test-secret-with-more-than-32-characters', now);
  for (const toolName of [RECORD_TOOL, PLAIN_TOOL]) {
    await service.setGrant({ ...scope, agentId: TEST_AGENT_ID, toolName, enabled: true, actorId: 'dono-1', requestId: `grant-${toolName}` });
  }
  await service.setLimits({ ...scope, executionsPerHour: 10_000, costUnitsPerHour: 10_000, concurrentTools: 500, actorId: 'dono-1', requestId: 'limits' });
  await service.setLimits({ ...scope, agentId: TEST_AGENT_ID, executionsPerHour: 10_000, costUnitsPerHour: 10_000, concurrentTools: 500, actorId: 'dono-1', requestId: 'limits-agent' });
  return service;
}

/** Pede uma ação de teste (fica pendente de aprovação). */
export function requestTool(service: AgentToolService, scope: AgentToolScope, actorId: string, access: EffectiveAccess, recordId?: string): Promise<AgentToolOperation> {
  return service.request({
    ...scope, agentId: TEST_AGENT_ID,
    toolName: recordId ? RECORD_TOOL : PLAIN_TOOL,
    payload: recordId ? { recordId } : { note: `pedido de ${actorId}` },
    actorId, requestId: `req-${randomUUID()}`, idempotencyKey: `idem-${randomUUID()}`, access,
  });
}
