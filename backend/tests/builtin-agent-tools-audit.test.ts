import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { crmAgentOpportunities } from '../api/src/agent-executions/agent-commercial.js';
import { agentFinanceAuditWriter, ledgerAgentReceivables } from '../api/src/agent-executions/agent-finance.js';
import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, inMemoryFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';
import { createBuiltinAgentToolRegistry } from '../api/src/agent-executions/builtin-agent-tools.js';
import { InMemoryCrmRepository, inMemoryCrmStore } from '../api/src/crm/index.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';

import type { AgentToolContext } from '../api/src/agent-executions/agent-tool.types.js';
import type { AuditTrailInsertRow } from '../api/src/audit-trail/index.js';
import type { DatabaseService } from '../api/src/database/index.js';
import type { WorkspaceRecordData, WorkspaceRecordResource } from '../api/src/workspace-records/index.js';
import type { FastifyInstance } from 'fastify';

/*
 * F1-FIX6 item 2: as ferramentas internas de agente (`builtin-agent-tools.ts`) escrevem em
 * `workspace_records` e não iam para a trilha. Agora cada criação, edição e exclusão grava
 * `record.*` como ator "agent" (o agente da execução), na empresa da execução e na mesma
 * transação da escrita (padrão `auditedRecordWrites` da FIX5): se a trilha falhar, nada é gravado.
 */

class FailableStore extends InMemoryAuditTrailStore {
  fail = false;
  override async insert(row: AuditTrailInsertRow): Promise<void> {
    if (this.fail) throw new Error('AUDIT_STORE_DOWN');
    await super.insert(row);
  }
}

type Row = WorkspaceRecordData & { id: string; tenantId: string; companyId: string; resource: WorkspaceRecordResource };

/** Como o repositório em memória do app: chama o gancho ANTES de aplicar a mudança (tudo ou nada). */
class HookedMemoryRecords {
  readonly rows: Row[] = [];

  async list() {
    return { items: [], total: 0, page: 1, pageSize: 100 };
  }

  async listAll() {
    return [];
  }

  async get(input: { tenantId: string; companyId: string; resource: WorkspaceRecordResource; id: string }) {
    const row = this.rows.find((item) => item.tenantId === input.tenantId && item.companyId === input.companyId && item.resource === input.resource && item.id === input.id);
    return row ? { ...row } : undefined;
  }

  async create(input: { tenantId: string; companyId: string; resource: WorkspaceRecordResource; data: WorkspaceRecordData; afterWrite?: (record: WorkspaceRecordData) => Promise<void> }) {
    const record: Row = { ...input.data, id: randomUUID(), tenantId: input.tenantId, companyId: input.companyId, resource: input.resource };
    await input.afterWrite?.({ ...record });
    this.rows.push(record);
    return { ...record };
  }

  async update(input: { tenantId: string; companyId: string; resource: WorkspaceRecordResource; id: string; data: WorkspaceRecordData; afterWrite?: (record: WorkspaceRecordData, previous: WorkspaceRecordData) => Promise<void> }) {
    const row = this.rows.find((item) => item.tenantId === input.tenantId && item.companyId === input.companyId && item.resource === input.resource && item.id === input.id);
    if (!row) return undefined;
    const next = { ...row, ...input.data };
    await input.afterWrite?.({ ...next }, { ...row });
    Object.assign(row, next);
    return { ...row };
  }

  async delete(input: { tenantId: string; companyId: string; resource: WorkspaceRecordResource; id: string; afterWrite?: (previous: WorkspaceRecordData) => Promise<void> }) {
    const row = this.rows.find((item) => item.tenantId === input.tenantId && item.companyId === input.companyId && item.resource === input.resource && item.id === input.id);
    if (!row) return false;
    await input.afterWrite?.({ ...row });
    this.rows.splice(this.rows.indexOf(row), 1);
    return true;
  }
}

function setup() {
  const records = new HookedMemoryRecords();
  const store = new FailableStore();
  const audit = new AuditTrailService({ repository: store, nodeEnv: 'test' });
  const app = {
    billing: { features: { requireFeature: async () => ({}) } },
    hasDecorator: (name: string) => name === 'auditTrail',
    auditTrail: audit,
  } as unknown as FastifyInstance;
  // F2-I2: o negócio é a oportunidade do funil (em memória) e o cliente da minuta é uma pessoa.
  const crm = new InMemoryCrmRepository();
  const opportunities = crmAgentOpportunities(inMemoryCrmStore(crm), { parties: { get: async () => null }, pricing: { getSalesperson: async () => null } }, () => audit);
  const parties = { get: async (_scope: unknown, id: string) => (id === 'c1' ? { id: 'c1', roles: ['customer' as const] } : null) };
  // F3-C4: a conta a receber do agente vai para o RAZÃO (memória), com a trilha como ator "agent".
  const financeSetup = new InMemoryFinanceSetupRepository();
  const ledger = new InMemoryFinanceLedgerRepository({ setup: financeSetup });
  const financeParties = new InMemoryFinancePartyReader();
  financeParties.add({ tenantId: 'tenant-agente', companyId: 'company-agente' }, { id: CUSTOMER, kind: 'pj', documentKind: 'cnpj' });
  const finance = ledgerAgentReceivables({
    ledger: (context) => new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger, setup: financeSetup, parties: financeParties, audit: agentFinanceAuditWriter(() => audit, context) })),
    setup: financeSetup,
    parties: financeParties,
    transaction: (_scope, work) => work(undefined),
    provision: async (_tx, scope) => financeSetup.provisionDefaults(scope),
  });
  const registry = createBuiltinAgentToolRegistry(app, {} as DatabaseService, { records: records as never, opportunities, parties, finance });
  return { records, store, registry, crm, ledger };
}

/** Cliente (pessoa) da empresa da execução, para a conta a receber do agente. */
const CUSTOMER = '00000000-0000-4000-8000-0000000000c1';
const RECEIVABLE = { customerId: CUSTOMER, customerName: 'Cliente', amount: 150, dueDate: '2026-12-20', description: 'Mensalidade' };

function context(signal: AbortSignal = new AbortController().signal): AgentToolContext {
  return {
    tenantId: 'tenant-agente',
    companyId: 'company-agente',
    agentId: 'agent-financeiro',
    actorId: 'user-aprovador',
    requestId: 'req-agente-1',
    executionId: 'exec-1',
    idempotencyKey: 'idem-1',
    signal,
    // F3-FIX7a: a ferramenta do financeiro decide com o perfil de quem executa (aqui, o dono da empresa).
    access: { profileId: 'dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } },
  } as AgentToolContext;
}

describe('F1-FIX6 item 2: ferramentas internas de agente na trilha, como ator "agent"', () => {
  it('tasks.create grava record.create com actorKind agent, o agente como ator e a empresa da execução', async () => {
    const { registry, store, records } = setup();
    const output = await registry.get('tasks.create').execute(context(), { title: 'Ligar para o cliente' }) as { id: string };
    expect(records.rows).toHaveLength(1);
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]).toMatchObject({
      tenantId: 'tenant-agente',
      companyId: 'company-agente',
      actorKind: 'agent',
      actorId: 'agent-financeiro',
      action: 'record.create',
      resource: 'tasks',
      recordId: output.id,
      requestId: 'req-agente-1',
    });
  });

  it('finance.create_receivable, contracts.create_draft e documents.create_draft também entram', async () => {
    const { registry, store, records } = setup();
    await registry.get('finance.create_receivable').execute(context(), RECEIVABLE);
    await registry.get('contracts.create_draft').execute(context(), { title: 'Contrato', customerId: 'c1', content: 'Conteúdo do contrato com mais de vinte caracteres.' });
    await registry.get('documents.create_draft').execute(context(), { title: 'Proposta', kind: 'proposal', content: 'Texto' });
    expect(store.rows.map((row) => [row.action, row.resource, row.actorKind])).toEqual([
      // F3-C4: o título nasce no razão (fin_documents), não no financeiro antigo de workspace_records.
      ['finance.document.create', 'fin_documents', 'agent'],
      // F2-I2: a minuta é documento do cliente (o recurso antigo `contracts` não é mais gravado).
      ['record.create', 'documents', 'agent'],
      ['record.create', 'documents', 'agent'],
    ]);
    expect(store.rows[0]).toMatchObject({ actorId: 'agent-financeiro', tenantId: 'tenant-agente', companyId: 'company-agente' });
    expect(records.rows.map((row) => row.resource)).toEqual(['documents', 'documents']);
  });

  it('F3-C4: a conta a receber do agente é um título do razão com origem "agente", idempotente pela execução', async () => {
    const { registry, ledger } = setup();
    const scope = { tenantId: 'tenant-agente', companyId: 'company-agente' };
    const output = await registry.get('finance.create_receivable').execute(context(), { ...RECEIVABLE, amount: 150.1 }) as { id: string; status: string; created: boolean };
    expect(output).toMatchObject({ status: 'pending', created: true });
    const aggregate = await ledger.findDocument(undefined, scope, output.id);
    expect(aggregate?.document).toMatchObject({
      direction: 'receber', origin: 'agente', originRef: 'exec-1', partyId: CUSTOMER, totalCents: 15_010, ownerId: 'user-aprovador', description: 'Mensalidade', competenceDate: '2026-12-20',
    });
    expect(aggregate?.installments).toEqual([expect.objectContaining({ dueDate: '2026-12-20', amountCents: 15_010, status: 'aberta', ownerId: 'user-aprovador' })]);
    // Retomar a mesma execução não lança outro título.
    const again = await registry.get('finance.create_receivable').execute(context(), { ...RECEIVABLE, amount: 150.1 }) as { id: string };
    expect(again.id).toBe(output.id);
    // F3-FIX5: a retomada não afirma que criou: created false, replayed true (e o schema de saída aceita).
    expect(output).toMatchObject({ created: true, replayed: false });
    expect(again).toMatchObject({ status: 'pending', created: false, replayed: true });
    const schema = registry.get('finance.create_receivable').outputSchema;
    expect(schema.parse(output)).toEqual(output);
    expect(schema.parse(again)).toEqual(again);
  });

  it('F3-C4: cliente de fora da empresa → 404 e valor com mais de 2 casas → 422 (nada lançado)', async () => {
    const { registry, ledger } = setup();
    await expect(registry.get('finance.create_receivable').execute(context(), { ...RECEIVABLE, customerId: '00000000-0000-4000-8000-0000000000ff' }))
      .rejects.toMatchObject({ code: 'AGENT_TOOL_CUSTOMER_NOT_FOUND', statusCode: 404 });
    await expect(registry.get('finance.create_receivable').execute(context(), { ...RECEIVABLE, amount: 150.555 }))
      .rejects.toMatchObject({ code: 'AGENT_TOOL_INPUT_INVALID', statusCode: 422 });
    expect(await ledger.listEntries(undefined, { tenantId: 'tenant-agente', companyId: 'company-agente' }, {})).toEqual([]);
  });

  it('deals.apply_discount grava crm.opportunity.update (oportunidade do funil) como agente, com o valor antes e depois', async () => {
    const { registry, store, crm } = setup();
    const scope = { tenantId: 'tenant-agente', companyId: 'company-agente' };
    const pipelineId = '00000000-0000-4000-8000-000000000001';
    const stageId = '00000000-0000-4000-8000-000000000011';
    const dealId = '00000000-0000-4000-8000-0000000000a1';
    await crm.transaction(async (tx) => {
      await crm.insertPipeline(tx, scope, { id: pipelineId, name: 'Funil', isDefault: true, position: 0, stages: [{ id: stageId, pipelineId, name: 'Proposta', position: 0, probabilityBp: 6000, kind: 'aberta' }] }, 'dono');
      await crm.insertOpportunity(tx, scope, { id: dealId, pipelineId, stageId, title: 'Oportunidade X', valueCents: 10_000, ownerId: 'dono', status: 'aberta', position: 0 }, 'dono');
    });
    await registry.get('deals.apply_discount').execute(context(), { dealId, discountPercent: 10, reason: 'cliente antigo' });
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]).toMatchObject({ action: 'crm.opportunity.update', resource: 'crm_opportunities', actorKind: 'agent', actorId: 'agent-financeiro', recordId: dealId });
    // F2-FIX14: a trilha guarda o antes/depois do valor (o que o agente mudou), não só que mudou.
    expect(store.rows[0]!.changes).toMatchObject({ valueCents: [10_000, 9_000] });
    expect((await crm.getOpportunity(scope, dealId))?.valueCents).toBe(9_000);
  });

  it('tarefa criada e desfeita por cancelamento: a criação e a exclusão vão para a trilha', async () => {
    const { registry, store, records } = setup();
    const controller = new AbortController();
    const create = records.create.bind(records);
    records.create = async (input) => {
      const created = await create(input);
      controller.abort();
      return created;
    };
    await expect(registry.get('tasks.create').execute(context(controller.signal), { title: 'Cancelada' })).rejects.toMatchObject({ code: 'AGENT_TOOL_CANCELLED' });
    expect(records.rows).toHaveLength(0);
    expect(store.rows.map((row) => row.action)).toEqual(['record.create', 'record.delete']);
    expect(store.rows.every((row) => row.actorKind === 'agent')).toBe(true);
  });

  it('se a trilha falhar, a ferramenta não grava nada', async () => {
    const { registry, store, records } = setup();
    store.fail = true;
    // F3-C4: no Postgres a trilha está na transação do lançamento (desfeito junto); aqui, a falha sobe.
    await expect(registry.get('finance.create_receivable').execute(context(), RECEIVABLE)).rejects.toMatchObject({ code: 'AUDIT_WRITE_FAILED' });
    await expect(registry.get('tasks.create').execute(context(), { title: 'Sem trilha' })).rejects.toMatchObject({ code: 'AUDIT_WRITE_FAILED' });
    expect(records.rows).toHaveLength(0);
  });
});
