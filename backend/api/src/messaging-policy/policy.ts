/**
 * F7-A3 (REQ-F7-007, 008 e 009; ADR-0010 §3.4): a decisão de poder enviar. É UMA função para todos os caminhos (tela, régua,
 * Sofia e automação). Pura: quem lê o banco é o `MessagingPolicyService.canSend`. Falha fechada: dado que falta ou que ela não
 * conhece nunca vira permissão.
 *
 * Fonte: whatsappbusiness.com/pt-br/policy (23/09/2026) e a página "send-messages" da Meta, lidas em 22/12/2026. Só envia a quem
 * deu permissão; a pedido de parar, para; texto livre só até 24 h da última mensagem do cliente; depois, só modelo aprovado.
 */
export type MessagingChannel = 'meta_whatsapp' | 'evolution' | 'web_chat';
export type MessagingCategory = 'utilidade' | 'marketing' | 'autenticacao';
/** Finalidade com situação própria. "Todas" existe só no registro: vale para as duas. */
export type ConsentPurpose = 'utilidade' | 'marketing';
export type SendKind = 'livre' | 'modelo';
/**
 * `resposta`: alguém escreveu e estamos respondendo. `empresa`: nós começamos (cobrança, lembrete, campanha). `confirmacao_saida`:
 * a única mensagem depois do SAIR, dizendo que a pessoa saiu; quem envia usa a chave `optout:<id do evento>`, que impede a segunda.
 */
export type SendInitiative = 'resposta' | 'empresa' | 'confirmacao_saida';

export type ConsentSnapshot = {
  status: 'concedido' | 'revogado' | 'sem_registro';
  /** Hora do pedido de parar mais recente. */
  revokedAt: Date | null;
  /** Saiu escrevendo a palavra (e não por registro de alguém da empresa). */
  revokedByWord: boolean;
};
export type TemplateState = { status: string; category: MessagingCategory; supported: boolean };

export type SendPolicyInput = {
  now: Date;
  /** Última mensagem do CLIENTE neste canal. */
  lastInboundAt: Date | null;
  channel: MessagingChannel;
  kind: SendKind;
  initiative: SendInitiative;
  category: MessagingCategory;
  consent: Record<ConsentPurpose, ConsentSnapshot>;
  /** Saiu da régua de cobrança (`fin_party_dunning_prefs`). */
  dunningOptOut: boolean;
  template: TemplateState | null;
};

export const MESSAGING_BLOCK_CODES = ['MESSAGING_WINDOW_CLOSED', 'MESSAGING_TEMPLATE_NOT_APPROVED', 'MESSAGING_OPTED_OUT', 'MESSAGING_CONSENT_REQUIRED'] as const;
export type MessagingBlockCode = (typeof MESSAGING_BLOCK_CODES)[number];
export type SendDecision =
  | { allowed: true; mode: SendKind }
  | { allowed: false; code: MessagingBlockCode; message: string; nextStep: string };

export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

const BLOCKS: Readonly<Record<MessagingBlockCode, { message: string; nextStep: string }>> = Object.freeze({
  MESSAGING_WINDOW_CLOSED: {
    message: 'Já se passaram 24 horas da última mensagem do cliente, e o WhatsApp não aceita mais texto livre.',
    nextStep: 'Envie um modelo de mensagem aprovado ou espere o cliente escrever.',
  },
  MESSAGING_TEMPLATE_NOT_APPROVED: {
    message: 'O modelo de mensagem não está aprovado na Meta ou não pode ser usado aqui.',
    nextStep: 'Escolha outro modelo ou atualize a lista de modelos em Configurações.',
  },
  MESSAGING_OPTED_OUT: {
    message: 'Esta pessoa pediu para não receber mensagens da empresa.',
    nextStep: 'Use outro canal. Para voltar a enviar, registre um novo consentimento da pessoa.',
  },
  MESSAGING_CONSENT_REQUIRED: {
    message: 'Não há consentimento desta pessoa registrado para este tipo de mensagem.',
    nextStep: 'Peça a permissão da pessoa e registre como e quando ela aceitou.',
  },
});

// O tipo já garante estes valores; a conferência é para o dado que chega sem passar por ele.
const CATEGORIES: readonly unknown[] = ['utilidade', 'marketing', 'autenticacao'];
const CHANNELS: readonly unknown[] = ['meta_whatsapp', 'evolution', 'web_chat'];
const CONSENT_STATUSES: readonly unknown[] = ['concedido', 'revogado', 'sem_registro'];

const block = (code: MessagingBlockCode): SendDecision => ({ allowed: false, code, ...BLOCKS[code] });
const timeOf = (value: Date | null | undefined): number => (value instanceof Date ? value.getTime() : Number.NaN);

/** Aberta de [última mensagem do cliente] até 24 h depois, sem incluir o limite. Mensagem "do futuro" não abre. */
export function serviceWindow(now: Date, lastInboundAt: Date | null): { open: boolean; closesAt: Date | null } {
  const [current, last] = [timeOf(now), timeOf(lastInboundAt)];
  if (Number.isNaN(last)) return { open: false, closesAt: null };
  return { open: last <= current && current - last < SERVICE_WINDOW_MS, closesAt: new Date(last + SERVICE_WINDOW_MS) };
}

export function decideSend(input: SendPolicyInput): SendDecision {
  const { open } = serviceWindow(input.now, input.lastInboundAt);
  const isTemplate = input.kind === 'modelo';
  // A categoria mais restrita manda: modelo de marketing pedido como "utilidade" continua sendo marketing.
  const purpose: ConsentPurpose = [input.category, isTemplate ? input.template?.category : undefined].includes('marketing') ? 'marketing' : 'utilidade';
  const known = CATEGORIES.includes(input.category) && CHANNELS.includes(input.channel) && (isTemplate || input.kind === 'livre');
  const consent = input.consent?.[purpose];
  if (!known || !consent || !CONSENT_STATUSES.includes(consent.status)) return block('MESSAGING_CONSENT_REQUIRED');
  const revoked = consent.status === 'revogado';

  if (!isTemplate && open && purpose === 'utilidade') {
    if (input.initiative === 'confirmacao_saida' && revoked && consent.revokedByWord) return { allowed: true, mode: 'livre' };
    if (input.initiative === 'resposta') {
      // Depois do SAIR, só responde se a pessoa voltou a escrever.
      return !revoked || timeOf(input.lastInboundAt) > timeOf(consent.revokedAt) ? { allowed: true, mode: 'livre' } : block('MESSAGING_OPTED_OUT');
    }
  }
  if (revoked) return block('MESSAGING_OPTED_OUT');
  // Texto livre fora da janela: na Meta não há consentimento que resolva; nos outros canais vale como iniciado pela empresa.
  if (!isTemplate && !open && input.channel === 'meta_whatsapp') return block('MESSAGING_WINDOW_CLOSED');
  if (input.dunningOptOut !== false) return block('MESSAGING_OPTED_OUT');
  if (consent.status !== 'concedido' || !['resposta', 'empresa'].includes(input.initiative)) return block('MESSAGING_CONSENT_REQUIRED');
  if (!isTemplate) return { allowed: true, mode: 'livre' };
  if (input.channel !== 'meta_whatsapp' || input.template?.status !== 'APPROVED' || input.template.supported !== true) return block('MESSAGING_TEMPLATE_NOT_APPROVED');
  return { allowed: true, mode: 'modelo' };
}

const ERRORS = {
  MESSAGING_CONTACT_NOT_FOUND: [404, 'Contato não encontrado.'],
  MESSAGING_CONSENT_NOTICE_REQUIRED: [422, 'Informe o texto que foi mostrado à pessoa, com o nome da empresa. Sem ele o consentimento não vale como prova.'],
  MESSAGING_CONSENT_INVALID: [422, 'O registro do consentimento não confere. Reveja a origem, a data (que não pode ser futura) e a mensagem indicada como prova.'],
  MESSAGING_CONSENT_KEY_REUSED: [409, 'Esta chave já foi usada em outro registro. Recarregue a página e tente de novo.'],
  MESSAGING_PHONE_REQUIRED: [422, 'O cadastro não tem telefone válido. Preencha o telefone antes de registrar o consentimento.'],
  MESSAGING_TEMPLATE_PARAMS_INVALID: [422, 'As informações do modelo não conferem: preencha todas as variáveis, sem deixar vazio e sem quebra de linha.'],
  MESSAGING_CONNECTION_REQUIRED: [409, 'Conecte o WhatsApp da empresa em Configurações para ler os modelos.'],
  MESSAGING_TEMPLATE_SYNC_FAILED: [502, 'A Meta não respondeu como esperado. Os modelos ficaram como estavam; tente de novo em alguns minutos.'],
} as const satisfies Record<string, readonly [number, string]>;
export type MessagingErrorCode = keyof typeof ERRORS;

export class MessagingError extends Error {
  readonly statusCode: number;
  readonly expose = true;

  constructor(readonly code: MessagingErrorCode, readonly details: Record<string, unknown> = {}) {
    super(ERRORS[code][1]);
    this.name = 'MessagingError';
    this.statusCode = ERRORS[code][0];
  }
}
