import { z } from 'zod';

import { auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { auditedRecordWrites } from '../audit-trail/workspace-record-audit.js';
import { formatBRL } from '../../../shared/src/money.js';
import { AutomationService } from '../automations/automation.service.js';
import { WorkspaceModuleAccessService } from '../workspace-records/workspace-module-access.service.js';
import { WorkspaceRecordsRepository } from '../workspace-records/workspace-records.repository.js';
import { AgentExecutionError } from './agent-execution.errors.js';
import { AgentToolRegistry } from './agent-tool.registry.js';
import { discountedCents, postgresAgentOpportunities, postgresAgentParties } from './agent-commercial.js';
import { postgresAgentReceivables, receivableCents } from './agent-finance.js';
import { assertApprovedAmount, deliveryOf, enqueue, postgresPorts, prepareMessage, queuedMessageOutput, registerBusinessActions } from './business-actions.js';

import type { AuditedRecordWrites } from '../audit-trail/workspace-record-audit.js';
import type { AgentOpportunities, AgentOpportunity, AgentParties } from './agent-commercial.js';
import type { AgentReceivables } from './agent-finance.js';
import type { DatabaseService } from '../database/index.js';
import type { BusinessActionPortsFactory } from './business-actions.js';
import type { AgentToolContext } from './agent-tool.types.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';

type BuiltinToolRecords = Pick<WorkspaceRecordsRepository, 'get' | 'getMany' | 'list' | 'listAll' | 'create' | 'update' | 'delete'>;

export interface BuiltinAgentToolDependencies {
  /** Só para testes: o repositório de registros. Em produção, o do banco. */
  records?: BuiltinToolRecords;
  /** F2-I2: oportunidades do funil (o negócio antigo, mesmo id). Em produção, Postgres + `CrmService`. */
  opportunities?: AgentOpportunities;
  /** F2-I2: pessoas (o cliente da minuta). Em produção, Postgres. */
  parties?: AgentParties;
  /** F3-C4: conta a receber no razão (`FinanceLedgerService`, origem `agente`). Em produção, Postgres + trilha do app. */
  finance?: AgentReceivables;
  /** F7-C5: as portas das ações novas e da mensagem. Em produção, Postgres. */
  business?: BusinessActionPortsFactory;
}

/** F2-I2: alvo de acesso do desconto: o dono da oportunidade, no recurso das telas de vendas e do funil. */
function opportunityAccessTarget(opportunity: AgentOpportunity) {
  return { resource: 'sales' as const, action: 'edit' as const, record: { ownerId: opportunity.ownerId } };
}

export function createBuiltinAgentToolRegistry(
  app: FastifyInstance,
  database: DatabaseService,
  dependencies: BuiltinAgentToolDependencies = {},
): AgentToolRegistry {
  const registry = new AgentToolRegistry();
  const records: BuiltinToolRecords = dependencies.records ?? new WorkspaceRecordsRepository(database);
  const modules = new WorkspaceModuleAccessService(records, app.billing.features);
  const sink = () => auditSinkOf(app);
  // F7-C5: com a operação travada, tudo passa pela transação de quem aprova; fora dela, pelo banco do aplicativo.
  const opportunitiesOn = (bound?: DatabaseService) => dependencies.opportunities ?? postgresAgentOpportunities(bound ?? database, sink);
  const partiesOn = (bound?: DatabaseService) => dependencies.parties ?? postgresAgentParties(bound ?? database);
  const recordsOn = (bound?: DatabaseService): BuiltinToolRecords => dependencies.records ?? (bound ? new WorkspaceRecordsRepository(bound) : records);
  const opportunities = opportunitiesOn();
  const inboxOn = (context: AgentToolContext) => (dependencies.business ?? ((given: AgentToolContext) => postgresPorts(app, given.database ?? database, given)))(context).inbox;
  /** O nome do cadastro, se existir. Pedido com cliente que não existe continua pendente e falha ao executar, como sempre. */
  const partyName = async (context: AgentToolContext, id: string) => (await partiesOn(context.database).get({ tenantId: context.tenantId, companyId: context.companyId }, id))?.name ?? null;
  const once = async (context: AgentToolContext, prepare: () => Promise<unknown>) => { if (context.prepared === undefined) await prepare(); };

  /**
   * F1-FIX6 item 2: toda escrita das ferramentas em `workspace_records` grava `record.*` na trilha,
   * na transação da escrita (padrão `auditedRecordWrites` da FIX5), como ator "agent": o agente da
   * execução, na empresa da execução. Não há requisição de usuário por trás (a execução pode ter
   * sido aprovada antes); o pedido "de sistema" só leva o id da requisição que originou a execução.
   * Se a trilha falhar, a escrita é desfeita e a ferramenta falha.
   */
  const writes = (context: AgentToolContext): AuditedRecordWrites => {
    const agentRequest = { id: context.requestId, ip: undefined, authenticated: false } as unknown as FastifyRequest;
    return auditedRecordWrites(recordsOn(context.database), auditHook(agentRequest, auditSinkOf(app)), {
      actorKind: 'agent',
      actorId: context.agentId,
      scope: { tenantId: context.tenantId, companyId: context.companyId },
    });
  };

  registry.register({
    name: 'tasks.create',
    title: 'Criar tarefa interna',
    description: 'Cria uma tarefa no espaço de trabalho da empresa autenticada.',
    reversible: true,
    externalEffect: false,
    riskLevel: 'low',
    impact: 'Adiciona uma tarefa interna; ela pode ser excluída posteriormente.',
    requiredPermission: 'workspace:data:write',
    accessTarget: { resource: 'tasks', action: 'create' },
    inputSchema: z.object({ title: z.string().trim().min(1).max(200), description: z.string().trim().max(2_000).optional(), dueAt: z.string().datetime().optional() }).strict(),
    outputSchema: z.object({ id: z.string().uuid(), created: z.literal(true) }).strict(),
    explain: () => 'Criar uma tarefa interna na empresa autenticada; o conteúdo permanece protegido.',
    execute: async (context, input) => {
      assertNotAborted(context.signal);
      const created = await writes(context).create({ tenantId: context.tenantId, companyId: context.companyId, resource: 'tasks', actorId: context.actorId, data: { title: input.title, description: input.description ?? '', dueAt: input.dueAt ?? null, status: 'pending', source: 'agent_tool', agentId: context.agentId, executionId: context.executionId } });
      if (context.signal.aborted) {
        await writes(context).delete({ tenantId: context.tenantId, companyId: context.companyId, resource: 'tasks', id: String(created.id), actorId: context.actorId });
        assertNotAborted(context.signal);
      }
      return { id: String(created.id), created: true as const };
    },
  });

  registry.register({
    name: 'whatsapp.send_text',
    title: 'Enviar mensagem por WhatsApp',
    description: 'Envia texto a um terceiro pela conexão WhatsApp da empresa.',
    reversible: false,
    externalEffect: true,
    riskLevel: 'high',
    impact: 'Põe uma mensagem a um terceiro na fila do WhatsApp da empresa. A janela de resposta e a autorização são conferidas antes de sair.',
    requiredPermission: 'workspace:data:write',
    accessTarget: { resource: 'inbox', action: 'create' },
    inputSchema: z.object({ to: z.string().regex(/^\d{8,15}$/u), text: z.string().trim().min(1).max(4_000), provider: z.enum(['meta_whatsapp', 'evolution']).optional(), channelKey: z.string().trim().min(1).max(200).optional() }).strict(),
    // F7-C5 (R-F7-14): a mensagem sai pela fila única, com a política do atendimento. O resultado diz em que pé ela está.
    outputSchema: queuedMessageOutput,
    explain: (input) => `Enviar uma mensagem de WhatsApp a um terceiro com número final ${input.to.slice(-4)}; exige aprovação humana.`,
    prepare: (context, input) => prepareMessage(app, context, { to: input.to, ...(input.provider ? { provider: input.provider } : {}), ...(input.channelKey ? { channelKey: input.channelKey } : {}) }),
    preview: async (_context, input) => ({
      resumo: 'Enviar uma mensagem de WhatsApp', valorCents: null, destinatario: input.to,
      efeitos: [`Texto: ${input.text}`, input.provider === 'meta_whatsapp' ? 'Sai pelo WhatsApp oficial da empresa.' : input.provider ? 'Sai pelo WhatsApp conectado por QR code.' : 'Sai pelo WhatsApp conectado da empresa.', 'Não dá para desfazer.'],
      reversivel: false, registros: [],
    }),
    execute: (context, input) => enqueue({ inbox: inboxOn(context) }, context, { body: input.text }),
    afterCommit: (context, output, input) => deliveryOf(app, context, output, { body: input.text }),
  });
  registry.register({
    name: 'deals.apply_discount',
    title: 'Aplicar desconto em oportunidade',
    description: 'Registra um desconto aprovado em uma oportunidade comercial da empresa.',
    reversible: false,
    externalEffect: false,
    riskLevel: 'high',
    impact: 'Altera o valor comercial da oportunidade; descontos acima de 30% não são aceitos por esta ferramenta.',
    requiredPermission: 'workspace:data:write',
    accessTarget: { resource: 'sales', action: 'edit' },
    inputSchema: z.object({ dealId: z.string().uuid(), discountPercent: z.number().min(0).max(30), reason: z.string().trim().min(3).max(500) }).strict(),
    outputSchema: z.object({ id: z.string().uuid(), discountPercent: z.number(), updated: z.literal(true) }).strict(),
    // F1-FIX17 item 2: o negócio tem dono; "só os seus" vale ao pedir e ao aprovar/executar.
    // F2-I2: o negócio é a oportunidade do funil (`crm_opportunities`, mesmo id do registro antigo).
    recordAccessTarget: async (scope, input, bound) => {
      const opportunity = await opportunitiesOn(bound).get(scope, input.dealId);
      return opportunity ? opportunityAccessTarget(opportunity) : undefined;
    },
    // F1-FIX19 item 1: a lista lê as oportunidades da página numa chamada só.
    recordAccessTargets: async (scope, inputs) => {
      const found = await opportunities.getMany(scope, [...new Set(inputs.map((input) => input.dealId))]);
      const byId = new Map(found.map((opportunity) => [opportunity.id, opportunity]));
      return inputs.map((input) => {
        const opportunity = byId.get(input.dealId);
        return opportunity ? opportunityAccessTarget(opportunity) : undefined;
      });
    },
    explain: (input) => `Aplicar desconto de ${input.discountPercent}% em uma oportunidade; exige aprovação humana e justificativa registrada.`,
    prepare: async (context) => { await modules.assertEnabled(context, 'crm'); return true; },
    preview: async (context, input) => {
      const current = await opportunitiesOn(context.database).get({ tenantId: context.tenantId, companyId: context.companyId }, input.dealId);
      const before = current?.valueCents;
      const after = before === undefined ? null : discountedCents(before, input.discountPercent);
      return {
        resumo: `Aplicar ${percent(input.discountPercent)} de desconto${current?.title ? ` na oportunidade "${current.title}"` : ' em uma oportunidade'}`, valorCents: after, destinatario: current?.contactName ?? null,
        efeitos: [...(before !== undefined && after !== null ? [`O valor passa de ${formatBRL(before)} para ${formatBRL(after)}.`] : []), `Motivo: ${input.reason}`],
        reversivel: false, registros: [{ tipo: 'oportunidade', id: input.dealId, nome: current?.title ?? null }],
      };
    },
    execute: async (context, input) => {
      assertNotAborted(context.signal);
      await once(context, () => modules.assertEnabled(context, 'crm'));
      // F2-I2: desconto no valor da oportunidade do funil; motivo nas observações; trilha `crm.*` na transação.
      const updated = await opportunitiesOn(context.database).applyDiscount(context, { id: input.dealId, discountPercent: input.discountPercent, reason: input.reason });
      if (!updated) throw new AgentExecutionError('AGENT_TOOL_DEAL_NOT_FOUND', 'A oportunidade não foi encontrada nesta empresa.', 404);
      if (updated.valueCents !== undefined) assertApprovedAmount(context, updated.valueCents);
      return { id: input.dealId, discountPercent: input.discountPercent, updated: true as const };
    },
  });

  registry.register({
    name: 'finance.create_receivable',
    title: 'Criar cobrança a receber',
    description: 'Cria uma cobrança interna pendente no financeiro da empresa; não envia cobrança ao cliente.',
    reversible: false,
    externalEffect: false,
    riskLevel: 'high',
    impact: 'Cria um título financeiro oficial. O envio ou emissão externa continua dependendo do provedor financeiro configurado.',
    requiredPermission: 'workspace:data:write',
    accessTarget: { resource: 'finance_receivables', action: 'create' },
    // F7-C5 (D-7): `amountCents`; o `amount` antigo, em reais, continua aceito e é lido por texto. O que fica gravado é sempre centavos.
    inputSchema: z.object({ customerId: z.string().trim().min(1).max(160), customerName: z.string().trim().min(1).max(160), amount: z.number().positive().max(10_000_000).optional(), amountCents: z.number().int().positive().max(1_000_000_000).optional(), dueDate: z.string().date(), description: z.string().trim().min(1).max(500) }).strict()
      .refine((input) => (input.amount === undefined) !== (input.amountCents === undefined), 'Informe o valor em amountCents (centavos) ou em amount (reais), um dos dois.')
      .transform(({ amount, amountCents, ...input }) => ({ ...input, amountCents: receivableCents({ amount, amountCents }) })),
    // F3-FIX5: retomar a mesma execução devolve o título que já existia — `created: false, replayed: true`.
    outputSchema: z.object({ id: z.string().uuid(), status: z.literal('pending'), created: z.boolean(), replayed: z.boolean() }).strict(),
    explain: (input) => 'Criar cobrança interna de ' + formatBRL(input.amountCents) + ' com vencimento em ' + input.dueDate + '; exige aprovação humana.',
    prepare: async (context) => { await modules.assertEnabled(context, 'finance'); return true; },
    preview: async (context, input) => {
      const name = await partyName(context, input.customerId) ?? input.customerName;
      return {
        resumo: `Criar uma conta a receber de ${formatBRL(input.amountCents)}`, valorCents: input.amountCents, destinatario: name,
        efeitos: [`Vencimento: ${input.dueDate.split('-').reverse().join('/')}.`, `Descrição: ${input.description}`, 'Entra no contas a receber. Nada é enviado ao cliente.'],
        reversivel: false, registros: [{ tipo: 'cliente', id: input.customerId, nome: name }],
      };
    },
    execute: async (context, input) => {
      assertNotAborted(context.signal);
      await once(context, () => modules.assertEnabled(context, 'finance'));
      const finance = dependencies.finance ?? postgresAgentReceivables(context.database ?? database, sink);
      // F3-C4: título no razão (origem `agente`, trilha `finance.*` como agente na mesma transação);
      // `pending` = parcela em aberto. O id devolvido é o do título (documento).
      const result = await finance.create(context, input);
      return { id: result.documentId, status: 'pending' as const, created: !result.replayed, replayed: result.replayed };
    },
  });

  registry.register({
    name: 'contracts.create_draft',
    title: 'Criar minuta de contrato',
    description: 'Cria uma minuta interna de contrato vinculada a um cliente; não envia para assinatura.',
    reversible: false,
    externalEffect: false,
    riskLevel: 'high',
    impact: 'Cria uma minuta jurídica na empresa. O envio e a assinatura exigem uma etapa separada e auditada.',
    requiredPermission: 'workspace:data:write',
    // F2-I2: a minuta é um DOCUMENTO do cliente; o contrato do domínio novo (`sales_contracts`) é cobrança recorrente.
    accessTarget: { resource: 'documents', action: 'create' },
    inputSchema: z.object({ title: z.string().trim().min(1).max(200), customerId: z.string().trim().min(1).max(160), content: z.string().trim().min(20).max(100_000) }).strict(),
    outputSchema: z.object({ id: z.string().uuid(), status: z.literal('draft'), created: z.literal(true) }).strict(),
    explain: () => 'Criar uma minuta de contrato interna; exige aprovação humana e não envia nada a terceiros.',
    prepare: async (context) => { await modules.assertEnabled(context, 'documents'); return true; },
    preview: async (context, input) => {
      const name = await partyName(context, input.customerId);
      return { ...draftPreview(`Criar a minuta de contrato "${input.title}"`, input.content), destinatario: name, registros: [{ tipo: 'cliente', id: input.customerId, nome: name }] };
    },
    execute: async (context, input) => {
      assertNotAborted(context.signal);
      await once(context, () => modules.assertEnabled(context, 'documents'));
      const customer = await partiesOn(context.database).get({ tenantId: context.tenantId, companyId: context.companyId }, input.customerId);
      if (!customer || !customer.roles.includes('customer')) throw new AgentExecutionError('AGENT_TOOL_CUSTOMER_NOT_FOUND', 'O cliente não foi encontrado nesta empresa.', 404);
      const created = await writes(context).create({ tenantId: context.tenantId, companyId: context.companyId, resource: 'documents', actorId: context.actorId, data: { title: input.title, kind: 'contract', partyId: customer.id, content: input.content, relatedId: customer.id, status: 'draft', source: 'agent_tool', agentId: context.agentId, executionId: context.executionId } });
      return { id: String(created.id), status: 'draft' as const, created: true as const };
    },
  });

  registry.register({
    name: 'documents.create_draft',
    title: 'Criar documento em rascunho',
    description: 'Cria um documento interno em rascunho, sem compartilhar ou emitir externamente.',
    reversible: false,
    externalEffect: false,
    riskLevel: 'medium',
    impact: 'Cria um documento persistido. Compartilhamento, assinatura e emissão continuam separados.',
    requiredPermission: 'workspace:data:write',
    accessTarget: { resource: 'documents', action: 'create' },
    inputSchema: z.object({ title: z.string().trim().min(1).max(200), kind: z.enum(['proposal', 'contract', 'report', 'other']), content: z.string().trim().min(1).max(100_000), relatedId: z.string().trim().min(1).max(160).optional() }).strict(),
    outputSchema: z.object({ id: z.string().uuid(), status: z.literal('draft'), created: z.literal(true) }).strict(),
    explain: () => 'Criar um documento interno em rascunho; exige revisão humana antes de qualquer compartilhamento.',
    prepare: async (context) => { await modules.assertEnabled(context, 'documents'); return true; },
    preview: async (_context, input) => draftPreview(`Criar o documento "${input.title}" em rascunho`, input.content),
    execute: async (context, input) => {
      assertNotAborted(context.signal);
      await once(context, () => modules.assertEnabled(context, 'documents'));
      const created = await writes(context).create({ tenantId: context.tenantId, companyId: context.companyId, resource: 'documents', actorId: context.actorId, data: { title: input.title, kind: input.kind, content: input.content, relatedId: input.relatedId ?? null, status: 'draft', source: 'agent_tool', agentId: context.agentId, executionId: context.executionId } });
      return { id: String(created.id), status: 'draft' as const, created: true as const };
    },
  });

  registry.register({
    name: 'automations.set_enabled',
    title: 'Ativar ou pausar automação',
    description: 'Altera o estado de uma automação já instalada na empresa.',
    reversible: false,
    externalEffect: false,
    riskLevel: 'high',
    impact: 'Pode iniciar ou interromper execuções futuras da automação; não executa ações retroativas.',
    requiredPermission: 'workspace:data:write',
    accessTarget: { resource: 'settings', action: 'edit' },
    inputSchema: z.object({ automationId: z.string().uuid(), enabled: z.boolean(), reason: z.string().trim().min(3).max(500) }).strict(),
    outputSchema: z.object({ id: z.string().uuid(), enabled: z.boolean(), updated: z.literal(true) }).strict(),
    explain: (input) => (input.enabled ? 'Ativar' : 'Pausar') + ' uma automação instalada; exige aprovação humana.',
    prepare: async (context, input) => {
      await modules.assertEnabled(context, 'automations');
      const scope = { tenantId: context.tenantId, companyId: context.companyId };
      if (input.enabled) await app.automation.assertRuleCanActivate(scope, input.automationId, await app.automationCapabilities(scope));
      return true;
    },
    preview: async (context, input) => {
      const rule = await recordsOn(context.database).get({ tenantId: context.tenantId, companyId: context.companyId, resource: 'automations', id: input.automationId });
      const name = typeof rule?.name === 'string' ? rule.name : null;
      return {
        resumo: `${input.enabled ? 'Ativar' : 'Pausar'} a automação${name ? ` "${name}"` : ''}`, valorCents: null, destinatario: null,
        efeitos: [input.enabled ? 'A automação volta a rodar nos próximos eventos.' : 'A automação para de rodar nos próximos eventos.', `Motivo: ${input.reason}`],
        reversivel: true, registros: [{ tipo: 'automacao', id: input.automationId, nome: name }],
      };
    },
    execute: async (context, input) => {
      assertNotAborted(context.signal);
      const scope = { tenantId: context.tenantId, companyId: context.companyId };
      await once(context, async () => {
        await modules.assertEnabled(context, 'automations');
        if (input.enabled) await app.automation.assertRuleCanActivate(scope, input.automationId, await app.automationCapabilities(scope));
      });
      const automation = context.database ? new AutomationService(new WorkspaceRecordsRepository(context.database)) : app.automation;
      const updated = await automation.updateRule(scope, { id: input.automationId, status: input.enabled ? 'active' : 'paused', actorId: context.actorId });
      return { id: updated.id, enabled: updated.status === 'active', updated: true as const };
    },
  });

  // F7-C5: oportunidade, orçamento, lembrete, cobrança de título existente e mensagem com modelo.
  registerBusinessActions(registry, app, database, modules, dependencies.business);

  return registry;
}

const percent = (value: number): string => `${String(value).replace('.', ',')}%`;

/** O começo do texto basta para reconhecer; o conteúdo inteiro já está preso à prévia pelo resumo do pedido. */
function draftPreview(resumo: string, content: string) {
  return {
    resumo, valorCents: null, destinatario: null as string | null, efeitos: [`Começo do texto: ${content.slice(0, 280)}${content.length > 280 ? '...' : ''}`, 'Fica como rascunho na empresa. Nada é enviado nem assinado.'],
    reversivel: true, registros: [] as Array<{ tipo: string; id: string | null; nome: string | null }>,
  };
}

function assertNotAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new AgentExecutionError('AGENT_TOOL_CANCELLED', 'A execução foi cancelada.', 409);
}
