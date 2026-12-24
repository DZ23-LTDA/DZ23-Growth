import { labelFrom } from "@/components/inbox/inbox-labels";

/** PONTOS-W2 (item 6): códigos das ações da Sofia em palavras simples; código novo nunca aparece cru. */
export const operationStatusLabel = labelFrom({
  pending_approval: "Aguardando aprovação",
  approved: "Aprovada",
  running: "Em execução",
  completed: "Concluída",
  failed: "Falhou",
  denied: "Negada",
  expired: "Expirada",
  cancelled: "Cancelada",
}, "Situação não informada");

export const operationRiskLabel = labelFrom({ low: "Baixo", medium: "Médio", high: "Alto", critical: "Crítico" }, "Não informado");

export const automationStatusLabel = labelFrom({ draft: "Rascunho", active: "Ativa", paused: "Pausada" }, "Situação não informada");

export const toolLabel = labelFrom({
  "automations.set_enabled": "Ativar ou pausar automação",
  "charges.create": "Gerar cobrança de um título",
  "contracts.create_draft": "Criar minuta de contrato",
  "deals.apply_discount": "Aplicar desconto em oportunidade",
  "documents.create_draft": "Criar documento em rascunho",
  "finance.create_receivable": "Criar cobrança a receber",
  "messages.send_template": "Enviar mensagem com modelo",
  "opportunities.create": "Criar oportunidade no funil",
  "quotes.create": "Criar orçamento",
  "reminders.create": "Criar lembrete",
  "tasks.create": "Criar tarefa",
  "whatsapp.send_text": "Enviar mensagem pelo WhatsApp",
}, "Ação da Sofia");

export const providerLabel = labelFrom({ ollama: "Ollama", deepseek: "DeepSeek" }, "Inteligência configurada pela empresa");

export const AGENT_ERROR_FALLBACK = "A ação não foi concluída. Confira os dados e tente de novo.";
export const agentErrorLabel = labelFrom({
  AGENT_INACTIVE: "O agente está desligado. Ligue o agente e tente de novo.",
  AGENT_NOT_FOUND: "O agente não existe mais.",
  AGENT_PROVIDER_UNAVAILABLE: "A inteligência da Sofia está fora do ar. Tente de novo em alguns minutos.",
  AGENT_TOOL_APPROVAL_EXPIRED: "O prazo para aprovar passou. Peça a ação de novo.",
  AGENT_TOOL_CANCELLED: "A ação foi cancelada antes de terminar.",
  AGENT_TOOL_CHARGE_UNCERTAIN: "A cobrança ficou sem confirmação. Ela não será repetida; confira em Cobranças.",
  AGENT_TOOL_CUSTOMER_NOT_FOUND: "O cliente não foi encontrado. Confira o cadastro.",
  AGENT_TOOL_DEAL_NOT_FOUND: "A oportunidade não foi encontrada. Confira no funil.",
  AGENT_TOOL_DENIED: "Quem pediu não tem permissão para esta ação.",
  AGENT_TOOL_EFFECT_AFTER_CANCEL: "A ação foi cancelada quando já tinha começado. Confira se ela chegou a valer.",
  AGENT_TOOL_INPUT_INVALID: "Os dados da ação estão incompletos ou errados. Peça de novo com os dados certos.",
  AGENT_TOOL_KILL_SWITCH_ACTIVE: "As ações da Sofia estão paradas nesta empresa. Reative para continuar.",
  AGENT_TOOL_LIMIT_EXCEEDED: "O limite de ações por hora foi atingido. Aguarde ou aumente o limite.",
  AGENT_TOOL_NOT_ENABLED: "Esta ferramenta está desligada para o agente. Ligue a ferramenta e tente de novo.",
  AGENT_TOOL_WHATSAPP_FAILED: "O WhatsApp não aceitou o envio. Confira a conexão e o número.",
}, AGENT_ERROR_FALLBACK);

/** O aviso depois de aprovar. Mensagem na fila ainda não foi enviada: diz a situação dela. */
export const approvedMessage = (delivery: { rotulo: string } | undefined): string =>
  delivery ? `Ação aprovada. Situação da mensagem: ${delivery.rotulo}.` : "Ação aprovada e processada.";
