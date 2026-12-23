/**
 * F3-E7: porta dos canais da régua de cobrança (e-mail, SMS, WhatsApp).
 *
 * Cada canal é um adaptador atrás de `MessageChannel` (porta + adaptador + simulador no mesmo contrato HTTP
 * + teste de contrato, como os provedores de pagamento da F3):
 *   - e-mail: conexão da EMPRESA (`resend`/`smtp` em `integration_connections`, credencial cifrada); no
 *     simulador, a API compatível com a Resend do `mensagens-simulador`;
 *   - SMS: provedor da PLATAFORMA (K1 recomendou a Zenvia; doc pública da API v2), `SMS_PROVIDER`;
 *   - WhatsApp: sai pela fila única do atendimento (F7-B7), pela conexão `meta_whatsapp` da empresa, só com MODELO
 *     APROVADO. A régua não tem canal próprio de WhatsApp. A Evolution (não oficial, sem modelos) não é usada.
 *
 * O erro do canal diz se a mensagem pode ter saído (`kind`):
 *   - `not_attempted`: nada chegou ao provedor (configuração, contato inválido, conexão recusada);
 *   - `rejected`: o provedor respondeu 4xx (não enviou);
 *   - `uncertain`: sem resposta ou 5xx (pode ter saído). A régua trata a dúvida como "já usou o dia":
 *     nunca manda outra no mesmo dia ao mesmo cliente pelo mesmo canal.
 *
 * O texto da mensagem nunca vai para log nem para erro (o banco guarda só o SHA-256 do corpo).
 */
import { z } from 'zod';

import type { FinanceScope } from '../../finance/setup/setup.repository.js';
import type { ProviderHealth } from '../../integrations/provider-health.types.js';

export const DUNNING_CHANNELS = ['email', 'sms', 'whatsapp'] as const;
export type DunningChannel = (typeof DUNNING_CHANNELS)[number];

export interface OutgoingMessage {
  /** E-mail, ou telefone só com dígitos e DDI (55…). */
  to: string;
  subject?: string;
  body: string;
  /** Só WhatsApp: nome do modelo aprovado na Meta. */
  templateName?: string;
  templateParams?: string[];
  /** Só WhatsApp: idioma do modelo (ex.: `pt_BR`); sem ele, o do canal. */
  templateLanguage?: string;
  /** Estável por envio (id do despacho): o provedor que aceita chave deduplica. */
  idempotencyKey: string;
}

export interface MessageChannel {
  readonly channel: DunningChannel;
  /** Nome lógico do provedor gravado na mensagem (`resend`, `smtp`, `zenvia`, `meta_whatsapp`, `simulador`). */
  readonly provider: string;
  send(scope: FinanceScope, message: OutgoingMessage): Promise<{ providerMessageId: string }>;
  /** Sem custo e sem dado de cliente. */
  healthCheck(scope: FinanceScope): Promise<ProviderHealth>;
}

export type ChannelFailureKind = 'not_attempted' | 'rejected' | 'uncertain';

export class MessageChannelError extends Error {
  constructor(readonly code: string, readonly kind: ChannelFailureKind, message = code) {
    super(message);
    this.name = 'MessageChannelError';
  }
}

/** Código curto e estável para gravar em `error_code` (nada de mensagem do provedor). */
export function channelErrorCode(error: unknown): { code: string; kind: ChannelFailureKind } {
  if (error instanceof MessageChannelError) return { code: /^[A-Z0-9_]{2,80}$/u.test(error.code) ? error.code : 'CHANNEL_FAILED', kind: error.kind };
  return { code: 'CHANNEL_FAILED', kind: 'uncertain' };
}

/** Motivos de "pulada" (o canal não manda e não é erro). */
export const DUNNING_SKIP_REASONS = [
  'cliente_optou_por_nao_receber',
  'canal_nao_permitido',
  'sem_contato',
  'canal_sem_provedor',
  'whatsapp_sem_modelo_aprovado',
  'whatsapp_sem_consentimento',
  'cobranca_pausada',
  'regua_desligada',
] as const;
export type DunningSkipReason = (typeof DUNNING_SKIP_REASONS)[number];

/** O que o roteador de canais devolve: o canal pronto, a fila única do atendimento (WhatsApp, F7-B7) ou o motivo de não mandar. */
export type ChannelResolution = { channel: MessageChannel } | { queue: true; provider: 'meta_whatsapp' } | { skip: DunningSkipReason };

export interface DunningChannelResolver {
  resolve(scope: FinanceScope, channel: DunningChannel): Promise<ChannelResolution>;
}

/* ------------------------------------------------------------------------------------------------
 * Contato
 * ---------------------------------------------------------------------------------------------- */

const EMAIL = /^[^\s@<>,;:"()[\]\\]+@[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?\.[A-Za-z]{2,63}$/u;

export function normalizeEmail(value: string | null | undefined): string | null {
  const text = (value ?? '').trim();
  return text.length <= 320 && EMAIL.test(text) ? text : null;
}

/**
 * Celular brasileiro em E.164 sem o "+": 55 + DDD + número (8 ou 9 dígitos). Aceita com ou sem 55, com
 * máscara. Outro país ou número curto → `null` (sem contato para SMS/WhatsApp).
 */
export function normalizeBrazilPhone(value: string | null | undefined): string | null {
  const raw = (value ?? '').trim();
  let digits = raw.replace(/\D/gu, '');
  // Com "+" ou "00" o número já traz o país: só vale o Brasil (55).
  const international = raw.startsWith('+') || digits.startsWith('00');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (!international && (digits.length === 10 || digits.length === 11)) digits = `55${digits}`;
  if (!/^55[1-9][0-9]\d{8,9}$/u.test(digits)) return null;
  return digits;
}

/* ------------------------------------------------------------------------------------------------
 * Ambiente (nomes entregues à junção de `config/env.ts` e `.env*.example`; nunca o valor)
 * ---------------------------------------------------------------------------------------------- */

export const MESSAGES_SIMULATOR_DEFAULT_URL = 'http://127.0.0.1:4660';
/**
 * Credenciais FALSAS que o roteador usa no modo simulador e que o `mensagens-simulador` aceita por padrão.
 * Não são segredo: só valem no simulador local (produção recusa o modo simulador).
 */
export const MESSAGES_SIMULATOR_CREDENTIALS = Object.freeze({
  smsApiToken: 'simulador-zenvia-token-0000000001',
  smsFrom: 'DZ23',
  zenviaWebhookToken: 'simulador-zenvia-webhook-token-000001',
  whatsappAccessToken: 'simulador-meta-token-00000000000001',
  whatsappPhoneNumberId: '100000000000001',
  whatsappAppSecret: 'simulador-meta-app-secret-000000001',
  emailApiKey: 're_simulador_0000000000000001',
  emailFrom: 'cobranca@simulador.dz23.test',
  /** F3-FIX4 (E7): segredo Svix (formato da Resend: prefixo + base64) dos avisos de entrega de e-mail no simulador. */
  resendWebhookSecret: `whsec_${Buffer.from('simulador-resend-webhook-000001', 'utf8').toString('base64')}`,
});
export const ZENVIA_API_BASE_URL = 'https://api.zenvia.com';

const dunningEnvSchema = z.object({
  NODE_ENV: z.string().default('development'),
  /** SMS da régua: desligado, simulador local ou Zenvia (recomendado na K1). */
  SMS_PROVIDER: z.enum(['none', 'simulador', 'zenvia']).default('none'),
  ZENVIA_API_TOKEN: z.string().trim().min(16).max(512).optional(),
  /** Remetente cadastrado na Zenvia (integração de SMS). */
  ZENVIA_SMS_FROM: z.string().trim().min(1).max(64).optional(),
  /** Cabeçalho secreto que a assinatura de status da Zenvia manda de volta (`x-dz23-webhook-token`). */
  ZENVIA_WEBHOOK_TOKEN: z.string().trim().min(24).max(512).optional(),
  /** WhatsApp da régua: conexão `meta_whatsapp` da empresa, simulador local ou desligado. */
  WHATSAPP_DUNNING_PROVIDER: z.enum(['conexao', 'simulador', 'none']).default('conexao'),
  /** E-mail da régua: conexão `resend`/`smtp` da empresa, simulador local ou desligado. */
  DUNNING_EMAIL_PROVIDER: z.enum(['conexao', 'simulador', 'none']).default('conexao'),
  MESSAGES_SIMULATOR_URL: z.string().url().default(MESSAGES_SIMULATOR_DEFAULT_URL),
});

export type DunningChannelsEnv = z.infer<typeof dunningEnvSchema>;

export class DunningEnvError extends Error {
  constructor(readonly code: 'DUNNING_SIMULATOR_IN_PRODUCTION' | 'DUNNING_ENV_INVALID', message: string) {
    super(message);
    this.name = 'DunningEnvError';
  }
}

/** Lê e confere o ambiente da régua. Produção recusa qualquer simulador; o simulador só em loopback. */
export function readDunningChannelsEnv(source: Readonly<Record<string, string | undefined>>): DunningChannelsEnv {
  const parsed = dunningEnvSchema.safeParse({
    NODE_ENV: source.NODE_ENV,
    SMS_PROVIDER: source.SMS_PROVIDER || undefined,
    ZENVIA_API_TOKEN: source.ZENVIA_API_TOKEN || undefined,
    ZENVIA_SMS_FROM: source.ZENVIA_SMS_FROM || undefined,
    ZENVIA_WEBHOOK_TOKEN: source.ZENVIA_WEBHOOK_TOKEN || undefined,
    WHATSAPP_DUNNING_PROVIDER: source.WHATSAPP_DUNNING_PROVIDER || undefined,
    DUNNING_EMAIL_PROVIDER: source.DUNNING_EMAIL_PROVIDER || undefined,
    MESSAGES_SIMULATOR_URL: source.MESSAGES_SIMULATOR_URL || undefined,
  });
  if (!parsed.success) {
    throw new DunningEnvError('DUNNING_ENV_INVALID', `Ambiente da régua inválido: ${parsed.error.issues.map((issue) => issue.path.join('.')).join(', ')}`);
  }
  const env = parsed.data;
  const usesSimulator = env.SMS_PROVIDER === 'simulador' || env.WHATSAPP_DUNNING_PROVIDER === 'simulador' || env.DUNNING_EMAIL_PROVIDER === 'simulador';
  if (usesSimulator && env.NODE_ENV === 'production') {
    throw new DunningEnvError('DUNNING_SIMULATOR_IN_PRODUCTION', 'O simulador de mensagens não pode ser usado em produção.');
  }
  if (usesSimulator && !isLoopbackUrl(env.MESSAGES_SIMULATOR_URL)) {
    throw new DunningEnvError('DUNNING_ENV_INVALID', 'MESSAGES_SIMULATOR_URL precisa ser http://127.0.0.1 (ou localhost).');
  }
  return env;
}

export function isLoopbackUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

/** Corta o fim (`/`) e devolve a origem + caminho base sem barra final. */
export function trimBaseUrl(value: string): string {
  return value.replace(/\/+$/u, '');
}
