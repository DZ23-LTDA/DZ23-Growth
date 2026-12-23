import type { ChannelDeliveryStatus } from './omnichannel.types.js';

/**
 * F7-B1 (REQ-F7-001 e 011): por que uma mensagem não saiu, em código estável e texto simples. O texto do provedor nunca passa
 * daqui. Códigos da Meta: página "error-codes", lida em 22/12/2026; ela manda decidir pelo código, não pelo HTTP.
 */
export type ThrottleTarget = 'numero' | 'conversa';
export type MetaFailure = { code: string; outcome: 'rejected' } | { code: string; outcome: 'not_attempted'; throttle: ThrottleTarget };

const RATE_LIMITED = 'WHATSAPP_RATE_LIMITED';
const REJECTED: Readonly<Record<string, string>> = {
  0: 'WHATSAPP_CONNECTION_INVALID', 10: 'WHATSAPP_CONNECTION_INVALID', 190: 'WHATSAPP_CONNECTION_INVALID', 200: 'WHATSAPP_CONNECTION_INVALID', 133010: 'WHATSAPP_CONNECTION_INVALID',
  368: 'WHATSAPP_NUMBER_RESTRICTED', 131031: 'WHATSAPP_NUMBER_RESTRICTED', 131048: 'WHATSAPP_NUMBER_RESTRICTED',
  131042: 'WHATSAPP_PAYMENT_METHOD_REQUIRED', 131047: 'MESSAGING_WINDOW_CLOSED', 131026: 'WHATSAPP_RECIPIENT_UNREACHABLE',
  131049: 'WHATSAPP_MARKETING_LIMITED', 131050: 'MESSAGING_OPTED_OUT',
  132000: 'MESSAGING_TEMPLATE_PARAMS_INVALID', 132001: 'MESSAGING_TEMPLATE_NOT_APPROVED', 132015: 'MESSAGING_TEMPLATE_NOT_APPROVED', 132016: 'MESSAGING_TEMPLATE_NOT_APPROVED',
};
const THROTTLED: Readonly<Record<string, ThrottleTarget>> = { 4: 'numero', 80007: 'numero', 130429: 'numero', 131056: 'conversa' };

/** `undefined`: a Meta não diz que recusou (131000, 131016, 5xx…); quem chama decide pelo resto, e na dúvida é incerto. */
export function metaFailure(providerCode: string | undefined): MetaFailure | undefined {
  if (providerCode === undefined) return undefined;
  const throttle = Object.hasOwn(THROTTLED, providerCode) ? THROTTLED[providerCode] : undefined;
  if (throttle) return { code: RATE_LIMITED, outcome: 'not_attempted', throttle };
  const code = Object.hasOwn(REJECTED, providerCode) ? REJECTED[providerCode] : undefined;
  return code ? { code, outcome: 'rejected' } : undefined;
}

/** Aviso de falha que chega depois (`META_<código>`, gravado na trilha) → motivo público. */
export function reasonFromWebhook(reasonCode: string | undefined): string {
  const provider = /^META_(\d+)$/u.exec(reasonCode ?? '')?.[1];
  if (!provider) return 'CHANNEL_DELIVERY_FAILED';
  return metaFailure(provider)?.code ?? 'WHATSAPP_PROVIDER_REJECTED';
}

export type OutboundReason = { code: string; message: string; nextStep: string };
const TEXTS: Readonly<Record<string, readonly [string, string]>> = {
  MESSAGING_WINDOW_CLOSED: ['Já se passaram 24 horas da última mensagem do cliente, e o WhatsApp não aceita mais texto livre.', 'Envie um modelo de mensagem aprovado ou espere o cliente escrever.'],
  MESSAGING_TEMPLATE_NOT_APPROVED: ['O modelo de mensagem não está aprovado na Meta ou não pode ser usado aqui.', 'Escolha outro modelo ou atualize a lista de modelos em Configurações.'],
  MESSAGING_TEMPLATE_PARAMS_INVALID: ['As informações do modelo não conferem com o que foi aprovado.', 'Preencha todas as variáveis do modelo e envie de novo.'],
  MESSAGING_OPTED_OUT: ['Esta pessoa pediu para não receber mensagens da empresa.', 'Use outro canal. Para voltar a enviar, registre uma nova autorização da pessoa.'],
  MESSAGING_CONSENT_REQUIRED: ['Não há autorização desta pessoa registrada para este tipo de mensagem.', 'Peça a autorização e registre como e quando ela aceitou.'],
  WHATSAPP_CONNECTION_REQUIRED: ['O WhatsApp da empresa não está conectado.', 'Conecte o WhatsApp da empresa em Configurações, Integrações.'],
  WHATSAPP_CONNECTION_INVALID: ['A Meta recusou a conexão do WhatsApp da empresa.', 'Confira a conexão em Configurações, Integrações, e salve a credencial de novo.'],
  WHATSAPP_NUMBER_RESTRICTED: ['A Meta restringiu os envios deste número da empresa.', 'Veja o aviso no Gerenciador do WhatsApp, no painel da Meta.'],
  WHATSAPP_PAYMENT_METHOD_REQUIRED: ['A conta da empresa na Meta está sem um meio de pagamento válido.', 'Cadastre o meio de pagamento no painel da Meta e envie de novo.'],
  WHATSAPP_RECIPIENT_UNREACHABLE: ['O WhatsApp não conseguiu entregar para este número.', 'Confirme se o número usa WhatsApp ou fale com a pessoa por outro canal.'],
  WHATSAPP_MARKETING_LIMITED: ['A Meta segurou esta mensagem de divulgação para não incomodar a pessoa.', 'Espere pelo menos 24 horas antes de tentar de novo.'],
  WHATSAPP_RATE_LIMITED: ['O WhatsApp pediu para esperar antes de novos envios.', 'O DZ23 tenta de novo sozinho; não precisa reenviar.'],
  WHATSAPP_PROVIDER_REJECTED: ['O WhatsApp recusou esta mensagem.', 'Confira o número e o conteúdo e envie de novo.'],
  WHATSAPP_EVOLUTION_NOT_ALLOWED: ['Esta empresa não pode usar a conexão não oficial do WhatsApp.', 'Conecte o número oficial da empresa pela Meta em Configurações, Integrações.'],
  WHATSAPP_NUMBER_IN_USE: ['O número desta conexão já está ligado em outro lugar do DZ23, e só um pode enviar.', 'Confira o WhatsApp em Configurações, Integrações, e deixe só uma conexão com este número.'],
  EVOLUTION_TENANT_INSTANCE_NOT_CONNECTED: ['O WhatsApp da empresa está desconectado.', 'Reconecte o WhatsApp em Configurações e envie de novo.'],
  BILLING_LICENSE_REQUIRED: ['O plano da empresa não está ativo, e os envios ficam parados.', 'Regularize o plano em Configurações, Assinatura.'],
  OMNICHANNEL_DISPATCH_UNCERTAIN: ['Não dá para saber se esta mensagem chegou: a resposta do WhatsApp se perdeu.', 'Não mande de novo ainda: confira com a pessoa ou no celular da empresa se ela chegou.'],
  // FIX-F7-W2 (R-F7-55): por que a mensagem ainda está na fila.
  MESSAGE_WAITING_TURN: ['Esta mensagem está na vez de sair.', 'O DZ23 envia sozinho em instantes; não precisa reenviar.'],
  MESSAGE_WAITING_PREVIOUS: ['Esta mensagem espera a anterior desta conversa sair, para chegar na ordem certa.', 'O DZ23 envia sozinho; não precisa reenviar.'],
  MESSAGE_RETRY_SCHEDULED: ['A última tentativa de envio não deu certo, e nada saiu.', 'O DZ23 tenta de novo sozinho. Se demorar, confira a conexão do WhatsApp.'],
  // F7-B7: cobrança na fila. Nada saiu; a régua refaz a conta e decide de novo.
  DUNNING_INSTALLMENT_CLOSED: ['A cobrança não saiu porque a parcela foi paga, negociada ou cancelada.', 'Não precisa fazer nada.'],
  DUNNING_PAUSED: ['A cobrança não saiu porque a cobrança automática desta parcela está pausada.', 'Para voltar a cobrar, retome a cobrança na parcela.'],
  DUNNING_CHARGE_CHANGED: ['A cobrança não saiu porque o valor ou o vencimento mudou.', 'O DZ23 monta outra mensagem com os dados de agora.'],
  DUNNING_OUTSIDE_WINDOW: ['A cobrança não saiu porque passou do horário permitido.', 'O DZ23 tenta de novo no próximo horário.'],
  DUNNING_QUEUE_EXPIRED: ['A cobrança ficou parada na fila e venceu o dia dela.', 'O DZ23 monta outra. Se repetir, confira a conexão do WhatsApp.'],
  DUNNING_NOT_DUE: ['A cobrança não saiu porque a régua não pede mais esta mensagem.', 'Não precisa fazer nada.'],
  DUNNING_RECIPIENT_CHANGED: ['A cobrança não saiu porque o telefone do cadastro não é o desta conversa.', 'Confira o telefone de cobrança no cadastro do cliente.'],
  DUNNING_CHANNEL_NOT_ALLOWED: ['Este cliente não aceita cobrança por WhatsApp.', 'Use outro canal.'],
  DUNNING_RESEND_NOT_ALLOWED: ['Cobrança automática não é reenviada por aqui, para o cliente não receber duas.', 'Se precisar falar agora, envie outra mensagem ao cliente.'],
  CHANNEL_DELIVERY_FAILED: ['A mensagem não foi entregue.', 'Tente de novo. Se continuar, confira a conexão do WhatsApp.'],
};

/** Texto do motivo para a tela. Código que não está na lista vira o motivo geral: detalhe interno não sai. */
export function outboundReason(code: string | undefined): OutboundReason | undefined {
  if (!code) return undefined;
  const known = Object.hasOwn(TEXTS, code) ? code : 'CHANNEL_DELIVERY_FAILED';
  const [message, nextStep] = TEXTS[known]!;
  return { code: known, message, nextStep };
}

const LABELS: Readonly<Record<ChannelDeliveryStatus, string>> = {
  queued: 'Na fila', accepted: 'Aceita pelo WhatsApp, sem confirmação de entrega', sent: 'Enviada', delivered: 'Entregue', read: 'Lida', failed: 'Não enviada', uncertain: 'Envio incerto',
};
export const deliveryLabel = (status: ChannelDeliveryStatus): string => LABELS[status];

const GENERIC_REASONS: readonly string[] = ['OUTBOUND_PROVIDER_REJECTED', 'OUTBOUND_PROVIDER_NOT_ATTEMPTED'];
/** O mesmo que `omnichannel_outbox_settle_message`: um código genérico não apaga o motivo já gravado. */
export const settledReason = (current: string | null | undefined, reasonCode: string): string => (GENERIC_REASONS.includes(reasonCode) ? current ?? reasonCode : reasonCode);
