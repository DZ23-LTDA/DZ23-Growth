import type { AutomationTemplate } from './automation.types.js';

export const automationTemplates: AutomationTemplate[] = [
  {
    key: 'crm-lead-whatsapp-follow-up',
    name: 'Novo contato para follow-up',
    description: 'Cria uma acao comercial depois que o backend registra um novo contato ou lead.',
    domain: 'crm',
    version: 1,
    status: 'active',
    category: 'sales', audience: 'Equipes comerciais', tags: ['contatos', 'CRM', 'follow-up'], requiredCapabilities: ['crm'], permissions: ['contacts:read', 'tasks:write'], riskLevel: 'low', cost: { currency: 'BRL', monthlyFixed: 0, costUnitsPerRun: 1, note: 'Sem mensalidade adicional; cria uma tarefa interna auditada.' },
    trigger: {
      type: 'workspace_event',
      event: 'contact.created',
      source: 'dz23-api',
    },
    actions: [
      {
        type: 'create_task',
        target: 'crm',
        label: 'Criar tarefa para vendedor responsavel',
      },
    ],
    executor: {
      kind: 'native_backend',
      backendMediated: true,
    },
  },
  {
    key: 'support-human-handoff-alert',
    name: 'Alerta de handoff humano',
    description: 'Registra uma notificacao operacional quando Sofia encaminha uma conversa para atendimento humano.',
    domain: 'support',
    version: 1,
    status: 'active',
    category: 'support', audience: 'Atendimento e suporte', tags: ['Sofia', 'handoff', 'SLA'], requiredCapabilities: ['messaging'], permissions: ['conversations:read', 'notifications:write'], riskLevel: 'low', cost: { currency: 'BRL', monthlyFixed: 0, costUnitsPerRun: 1, note: 'Sem mensalidade adicional no DZ23.' },
    trigger: {
      type: 'workspace_event',
      event: 'sofia.handoff.requested',
      source: 'dz23-api',
    },
    actions: [
      {
        type: 'notify_team',
        target: 'support',
        label: 'Avisar equipe de atendimento',
      },
    ],
    executor: {
      kind: 'native_backend',
      backendMediated: true,
    },
  },
  {
    key: 'sales-lead-follow-up', name: 'Recuperação automática de leads', description: 'Cria follow-up comercial para leads sem retorno e organiza a próxima abordagem.', domain: 'crm', version: 1, status: 'active', category: 'sales', audience: 'Vendas e pré-vendas', tags: ['leads', 'recuperação', 'CRM'], requiredCapabilities: ['crm', 'scheduler'], permissions: ['contacts:read', 'tasks:write'], riskLevel: 'medium', cost: { currency: 'BRL', monthlyFixed: 0, costUnitsPerRun: 2, note: 'Sem envio automático de mensagens; cria ações internas auditáveis.' }, trigger: { type: 'schedule', event: 'lead.follow_up_due', source: 'dz23-api' }, actions: [{ type: 'record_follow_up', target: 'crm', label: 'Registrar próxima abordagem comercial' }, { type: 'create_task', target: 'crm', label: 'Criar tarefa para lead sem retorno' }], executor: { kind: 'native_backend', backendMediated: true },
  },
  {
    key: 'finance-overdue-recovery', name: 'Cobrança e recuperação de atrasos', description: 'Organiza contatos de cobrança para títulos vencidos com histórico auditável.', domain: 'operations', version: 1, status: 'active', category: 'finance', audience: 'Financeiro e cobrança', tags: ['cobrança', 'inadimplência', 'financeiro'], requiredCapabilities: ['finance', 'scheduler'], permissions: ['finance:read', 'tasks:write'], riskLevel: 'high', cost: { currency: 'BRL', monthlyFixed: 0, costUnitsPerRun: 3, note: 'Não movimenta valores nem envia mensagens automaticamente.' }, trigger: { type: 'schedule', event: 'receivable.overdue', source: 'dz23-api' }, actions: [{ type: 'create_task', target: 'finance', label: 'Criar ação de cobrança' }, { type: 'notify_team', target: 'finance', label: 'Avisar equipe financeira' }], executor: { kind: 'native_backend', backendMediated: true },
  },
  {
    key: 'calendar-appointment-confirmation', name: 'Confirmação de agenda', description: 'Cria lembretes e tarefas de confirmação antes de compromissos agendados.', domain: 'operations', version: 1, status: 'active', category: 'operations', audience: 'Clínicas, serviços e consultórios', tags: ['agenda', 'confirmação', 'lembrete'], requiredCapabilities: ['calendar', 'scheduler'], permissions: ['calendar:read', 'tasks:write'], riskLevel: 'medium', cost: { currency: 'BRL', monthlyFixed: 0, costUnitsPerRun: 2, note: 'Cria tarefas internas; não envia mensagens sem uma ação de canal aprovada.' }, trigger: { type: 'schedule', event: 'appointment.confirmation_due', source: 'dz23-api' }, actions: [{ type: 'create_task', target: 'calendar', label: 'Confirmar presença do cliente' }], executor: { kind: 'native_backend', backendMediated: true },
  },
  {
    key: 'sales-post-sale-follow-up', name: 'Pós-venda e recompra', description: 'Agenda contato de satisfação e nova oportunidade após uma venda concluída.', domain: 'crm', version: 1, status: 'active', category: 'sales', audience: 'Comércio e serviços', tags: ['pós-venda', 'recompra', 'NPS'], requiredCapabilities: ['crm'], permissions: ['deals:read', 'tasks:write'], riskLevel: 'low', cost: { currency: 'BRL', monthlyFixed: 0, costUnitsPerRun: 1, note: 'Sem mensalidade adicional no DZ23.' }, trigger: { type: 'workspace_event', event: 'deal.won', source: 'dz23-api' }, actions: [{ type: 'record_follow_up', target: 'crm', label: 'Agendar contato de pós-venda' }], executor: { kind: 'native_backend', backendMediated: true },
  },
  {
    key: 'documents-contract-renewal', name: 'Renovação de contratos', description: 'Cria tarefas antes do vencimento de contratos e sinaliza responsáveis.', domain: 'operations', version: 1, status: 'active', category: 'operations', audience: 'Administrativo e jurídico', tags: ['contratos', 'renovação', 'documentos'], requiredCapabilities: ['documents', 'scheduler'], permissions: ['contracts:read', 'tasks:write'], riskLevel: 'low', cost: { currency: 'BRL', monthlyFixed: 0, costUnitsPerRun: 1, note: 'Sem mensalidade adicional no DZ23.' }, trigger: { type: 'schedule', event: 'contract.renewal_due', source: 'dz23-api' }, actions: [{ type: 'create_task', target: 'contracts', label: 'Revisar renovação contratual' }, { type: 'notify_team', target: 'operations', label: 'Avisar responsável pelo contrato' }], executor: { kind: 'native_backend', backendMediated: true },
  },
  {
    key: 'inventory-replenishment-alert', name: 'Reposição de estoque', description: 'Cria ação operacional quando um produto atinge o estoque mínimo.', domain: 'operations', version: 1, status: 'active', category: 'operations', audience: 'Varejo, restaurantes e distribuidores', tags: ['estoque', 'compras', 'ruptura'], requiredCapabilities: ['inventory'], permissions: ['inventory:read', 'tasks:write'], riskLevel: 'low', cost: { currency: 'BRL', monthlyFixed: 0, costUnitsPerRun: 1, note: 'Sem mensalidade adicional no DZ23.' }, trigger: { type: 'workspace_event', event: 'inventory.low_stock', source: 'dz23-api' }, actions: [{ type: 'create_task', target: 'inventory', label: 'Providenciar reposição do produto' }], executor: { kind: 'native_backend', backendMediated: true },
  },
];

export function getAutomationTemplate(templateKey: string): AutomationTemplate | undefined {
  return automationTemplates.find((template) => template.key === templateKey);
}
