/**
 * F3-FIX4 (E7): aviso de entrega da régua de cobrança (rota pública `POST /api/webhooks/dunning/:provider`).
 *
 * O provedor avisa quando a mensagem foi entregue, lida ou não entregue. A origem é conferida ANTES de qualquer
 * leitura do banco, com a verificação de cada canal:
 *   - `zenvia` (SMS): cabeçalho secreto da assinatura (`x-dz23-webhook-token`), `verifyZenviaStatusCallback` (E7);
 *   - `meta` (WhatsApp): `X-Hub-Signature-256` com o app secret, `verifyMetaStatusCallback` (E7);
 *   - `resend` (e-mail): assinatura Svix (`svix-id`, `svix-timestamp` até 5 min, `svix-signature` v1 =
 *     HMAC-SHA256 em base64 de `id.timestamp.corpo` com a chave do `whsec_…`), `verifyResendStatusCallback`.
 * Depois, a empresa vem do id do provedor pela função SECURITY DEFINER `dz23_private.fin_dunning_message_scope`
 * (migração 001750: só tenant/company) e a mensagem ENVIADA ganha `delivery_status` (`entregue`, `lida`,
 * `nao_entregue`) e `delivered_at`, só para a frente (não entregue depois de entregue não volta atrás). Mensagem
 * desconhecida → nada muda (200, o provedor não repete à toa). Nenhum dado pessoal (telefone, e-mail, corpo) vai
 * para log, erro ou banco: só contagens.
 *
 * F3-FIX5 (E7): no mesmo aviso ASSINADO da Meta chegam as respostas do cliente. Resposta "SAIR" (texto, botão ou
 * resposta rápida; também PARAR/PARE/STOP/DESCADASTRAR/CANCELAR, a mensagem inteira) que RESPONDE à nossa mensagem
 * (`context.id` = id do provedor da mensagem da régua) descadastra o cliente dela (`replies.optOutByReply`). Sem
 * contexto não dá para saber de qual empresa/cliente é: ignorada (limitação registrada). O texto e o telefone não
 * são gravados nem logados.
 */
import { createHmac } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { MESSAGES_SIMULATOR_CREDENTIALS, MessageChannelError } from './channels/channel.port.js';
import { constantTimeEquals, verifyZenviaStatusCallback } from './channels/sms.channel.js';
import { verifyMetaStatusCallback } from './channels/whatsapp.channel.js';

import type { DatabaseService } from '../database/index.js';
import type { FinanceScope } from '../finance/setup/setup.repository.js';
import type { DunningChannel } from './channels/channel.port.js';
import type { DeliveryReceipt, DeliveryReceiptStatus } from './channels/sms.channel.js';

export const DUNNING_RECEIPT_PROVIDERS = ['zenvia', 'meta', 'resend'] as const;
export type DunningReceiptProvider = (typeof DUNNING_RECEIPT_PROVIDERS)[number];
export const DUNNING_DELIVERY_ACTOR = 'sistema:regua-entrega';
export const DUNNING_RECEIPT_MAX_BYTES = 256 * 1024;
/** Tolerância do carimbo da Svix (a Resend recomenda 5 min). */
export const RESEND_SIGNATURE_TOLERANCE_MS = 5 * 60_000;

const CHANNEL_OF: Readonly<Record<DunningReceiptProvider, DunningChannel>> = { zenvia: 'sms', meta: 'whatsapp', resend: 'email' };

/** Situação de entrega gravada na mensagem (só para a frente). */
export type DunningDeliveryStatus = 'nao_entregue' | 'entregue' | 'lida';
const RANK: Readonly<Record<DunningDeliveryStatus, number>> = { nao_entregue: 1, entregue: 2, lida: 3 };
const DELIVERY_OF: Readonly<Partial<Record<DeliveryReceiptStatus, DunningDeliveryStatus>>> = { entregue: 'entregue', lida: 'lida', falhou: 'nao_entregue' };

export class DunningReceiptError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: 'DUNNING_RECEIPT_INVALID' | 'DUNNING_RECEIPT_NOT_CONFIGURED' | 'DUNNING_RECEIPT_NOT_FOUND') {
    super(code === 'DUNNING_RECEIPT_INVALID' ? 'Aviso recusado.'
      : code === 'DUNNING_RECEIPT_NOT_CONFIGURED' ? 'Pronto, aguardando credencial: o aviso de entrega deste provedor não está configurado neste ambiente.'
        : 'Route not found.');
    this.name = 'DunningReceiptError';
    this.statusCode = code === 'DUNNING_RECEIPT_INVALID' ? 400 : code === 'DUNNING_RECEIPT_NOT_CONFIGURED' ? 503 : 404;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Resend (Svix)
 * ---------------------------------------------------------------------------------------------- */

const RESEND_STATUS: Readonly<Record<string, DeliveryReceiptStatus>> = {
  'email.sent': 'enviada', 'email.delivered': 'entregue', 'email.opened': 'lida', 'email.bounced': 'falhou', 'email.failed': 'falhou',
};

function header(headers: Readonly<Record<string, string | string[] | undefined>>, name: string): string | undefined {
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
  return Array.isArray(entry) ? entry[0] : entry;
}

function invalid(): MessageChannelError {
  return new MessageChannelError('DUNNING_RECEIPT_INVALID', 'rejected', 'DUNNING_RECEIPT_INVALID: retorno de entrega inválido');
}

/** Confere a assinatura Svix da Resend em tempo constante e devolve o status do e-mail. Lança `DUNNING_RECEIPT_INVALID` sem detalhe. */
export function verifyResendStatusCallback(rawBody: string | Buffer, headers: Readonly<Record<string, string | string[] | undefined>>, secret: string,
  now: Date = new Date()): DeliveryReceipt[] {
  const body = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  const id = header(headers, 'svix-id');
  const timestamp = header(headers, 'svix-timestamp');
  const signatures = header(headers, 'svix-signature');
  if (!secret.startsWith('whsec_') || body.length > DUNNING_RECEIPT_MAX_BYTES || !id || id.length > 200 || !timestamp || !/^\d{1,12}$/u.test(timestamp) || !signatures) throw invalid();
  if (Math.abs(now.getTime() - Number(timestamp) * 1000) > RESEND_SIGNATURE_TOLERANCE_MS) throw invalid();
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64');
  if (key.length < 16) throw invalid();
  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64');
  const valid = signatures.split(' ').some((part) => {
    const [version, value] = part.split(',', 2);
    return version === 'v1' && typeof value === 'string' && constantTimeEquals(value, expected);
  });
  if (!valid) throw invalid();
  let event: { type?: unknown; created_at?: unknown; data?: { email_id?: unknown } };
  try {
    event = JSON.parse(body) as typeof event;
  } catch {
    throw invalid();
  }
  const status = typeof event?.type === 'string' ? RESEND_STATUS[event.type] : undefined;
  const emailId = event?.data?.email_id;
  if (typeof emailId !== 'string' || emailId === '' || emailId.length > 200) throw invalid();
  if (!status) return [];
  const at = typeof event.created_at === 'string' && !Number.isNaN(Date.parse(event.created_at)) ? new Date(event.created_at).toISOString() : now.toISOString();
  return [{ providerMessageId: emailId, status, at }];
}

/* ------------------------------------------------------------------------------------------------
 * Resposta "SAIR" (Meta)
 * ---------------------------------------------------------------------------------------------- */

const OPT_OUT_WORDS: ReadonlySet<string> = new Set(['SAIR', 'PARAR', 'PARE', 'STOP', 'DESCADASTRAR', 'CANCELAR']);

/** A mensagem inteira é um pedido de saída? (sem acento, maiúsculas, sem pontuação nem espaços nas pontas) */
export function isOptOutReply(text: unknown): boolean {
  if (typeof text !== 'string' || text.length > 100) return false;
  const word = text.normalize('NFD').replace(/\p{Mn}/gu, '').toUpperCase().replace(/[^A-Z]+/gu, ' ').trim();
  return OPT_OUT_WORDS.has(word);
}

/**
 * Ids (do provedor) das NOSSAS mensagens que o cliente respondeu com "SAIR". Só chamar DEPOIS de conferir a
 * assinatura (`verifyMetaStatusCallback`). Corpo inválido → lista vazia.
 */
export function metaOptOutReplyIds(rawBody: string | Buffer): string[] {
  let payload: { entry?: Array<{ changes?: Array<{ value?: { messages?: Array<Record<string, unknown>> } }> }> };
  try {
    payload = JSON.parse(typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8')) as typeof payload;
  } catch {
    return [];
  }
  const ids: string[] = [];
  for (const item of Array.isArray(payload?.entry) ? payload.entry : []) {
    for (const change of Array.isArray(item?.changes) ? item.changes : []) {
      const messages = change?.value?.messages;
      for (const message of Array.isArray(messages) ? messages : []) {
        const context = message?.context as { id?: unknown } | undefined;
        if (typeof context?.id !== 'string' || context.id === '' || context.id.length > 200) continue;
        const button = message.button as { text?: unknown; payload?: unknown } | undefined;
        const reply = (message.interactive as { button_reply?: { title?: unknown; id?: unknown } } | undefined)?.button_reply;
        const candidates = [(message.text as { body?: unknown } | undefined)?.body, button?.text, button?.payload, reply?.title, reply?.id];
        if (candidates.some(isOptOutReply) && !ids.includes(context.id)) ids.push(context.id);
      }
    }
  }
  return ids;
}

/** Quem descadastra pela resposta (o serviço da régua). */
export interface DunningReplyHandler {
  optOutByReply(channel: DunningChannel, providerMessageId: string): Promise<number>;
}

/* ------------------------------------------------------------------------------------------------
 * Segredos pelo ambiente
 * ---------------------------------------------------------------------------------------------- */

export interface DunningReceiptSecrets {
  zenviaToken: string | null;
  metaAppSecret: string | null;
  resendWebhookSecret: string | null;
}

/**
 * Simulador → as credenciais falsas do `mensagens-simulador` (produção recusa o simulador na leitura do ambiente da
 * régua); real → `ZENVIA_WEBHOOK_TOKEN`, o app secret da Meta (`META_APP_SECRET` ou `WHATSAPP_APP_SECRET`, o mesmo
 * app da plataforma que a Sofia usa) e `RESEND_WEBHOOK_SECRET`; canal desligado → `null` (503).
 */
export function dunningReceiptSecrets(env: Readonly<Record<string, string | undefined>>): DunningReceiptSecrets {
  const value = (name: string) => {
    const text = env[name]?.trim();
    return text ? text : null;
  };
  const sms = env.SMS_PROVIDER ?? 'none';
  const whatsapp = env.WHATSAPP_DUNNING_PROVIDER ?? 'conexao';
  const email = env.DUNNING_EMAIL_PROVIDER ?? 'conexao';
  return {
    zenviaToken: sms === 'simulador' ? MESSAGES_SIMULATOR_CREDENTIALS.zenviaWebhookToken : sms === 'zenvia' ? value('ZENVIA_WEBHOOK_TOKEN') : null,
    metaAppSecret: whatsapp === 'simulador' ? MESSAGES_SIMULATOR_CREDENTIALS.whatsappAppSecret
      : whatsapp === 'conexao' ? value('META_APP_SECRET') ?? value('WHATSAPP_APP_SECRET') : null,
    // Só o formato da Svix (`whsec_…`) conta como configurado (o placeholder do .env de exemplo não).
    resendWebhookSecret: email === 'simulador' ? MESSAGES_SIMULATOR_CREDENTIALS.resendWebhookSecret
      : email === 'conexao' && value('RESEND_WEBHOOK_SECRET')?.startsWith('whsec_') ? value('RESEND_WEBHOOK_SECRET') : null,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Gravação
 * ---------------------------------------------------------------------------------------------- */

export interface DunningDeliveryUpdate {
  channel: DunningChannel;
  providerMessageId: string;
  status: DunningDeliveryStatus;
  at: string;
}

export interface DunningDeliveryStore {
  /** Empresas das mensagens enviadas com este id do provedor (sem sessão; só tenant/company). */
  messageScopes(channel: DunningChannel, providerMessageId: string): Promise<FinanceScope[]>;
  /** Grava a entrega nas mensagens 'enviada' da empresa (só para a frente); devolve quantas mudaram. */
  recordDelivery(scope: FinanceScope, update: DunningDeliveryUpdate): Promise<number>;
}

export class DrizzleDunningDeliveryStore implements DunningDeliveryStore {
  constructor(private readonly database: DatabaseService) {}

  async messageScopes(channel: DunningChannel, providerMessageId: string): Promise<FinanceScope[]> {
    const rows = await this.database.getClient().execute(sql`
      SELECT tenant_id, company_id FROM dz23_private.fin_dunning_message_scope(${channel}, ${providerMessageId})
    `);
    return (rows.rows as Array<{ tenant_id: string; company_id: string }>).map((row) => ({ tenantId: row.tenant_id, companyId: row.company_id }));
  }

  async recordDelivery(scope: FinanceScope, update: DunningDeliveryUpdate): Promise<number> {
    return this.database.withTenantScope(scope, async (tx) => {
      const result = await tx.execute(sql`
        UPDATE public.fin_dunning_messages AS m
           SET delivery_status = ${update.status},
               delivered_at = CASE WHEN ${update.status} IN ('entregue', 'lida') THEN COALESCE(m.delivered_at, ${update.at}::timestamptz) ELSE m.delivered_at END,
               updated_by = ${DUNNING_DELIVERY_ACTOR}
         WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.channel = ${update.channel}
           AND m.provider_message_id = ${update.providerMessageId} AND m.status = 'enviada'
           AND COALESCE(pg_catalog.array_position(ARRAY['nao_entregue', 'entregue', 'lida']::text[], m.delivery_status), 0)
             < pg_catalog.array_position(ARRAY['nao_entregue', 'entregue', 'lida']::text[], ${update.status}::text)
        RETURNING m.id
      `);
      return result.rows.length;
    });
  }
}

type MemoryMessage = FinanceScope & { id: string; channel: DunningChannel; providerMessageId: string; status: 'enviada'; deliveryStatus: DunningDeliveryStatus | null; deliveredAt: string | null };

/** Memória (testes de rota). */
export class InMemoryDunningDeliveryStore implements DunningDeliveryStore {
  private readonly messages = new Map<string, MemoryMessage>();

  seed(scope: FinanceScope, message: { channel: DunningChannel; providerMessageId: string }): string {
    const id = `msg-${this.messages.size + 1}`;
    this.messages.set(id, { ...scope, id, channel: message.channel, providerMessageId: message.providerMessageId, status: 'enviada', deliveryStatus: null, deliveredAt: null });
    return id;
  }

  get(id: string): MemoryMessage | undefined {
    const found = this.messages.get(id);
    return found ? { ...found } : undefined;
  }

  async messageScopes(channel: DunningChannel, providerMessageId: string): Promise<FinanceScope[]> {
    const scopes = new Map<string, FinanceScope>();
    for (const message of this.messages.values()) {
      if (message.channel === channel && message.providerMessageId === providerMessageId && message.status === 'enviada') {
        scopes.set(`${message.tenantId}|${message.companyId}`, { tenantId: message.tenantId, companyId: message.companyId });
      }
    }
    return [...scopes.values()];
  }

  async recordDelivery(scope: FinanceScope, update: DunningDeliveryUpdate): Promise<number> {
    let changed = 0;
    for (const message of this.messages.values()) {
      if (message.tenantId !== scope.tenantId || message.companyId !== scope.companyId || message.channel !== update.channel
        || message.providerMessageId !== update.providerMessageId || message.status !== 'enviada') continue;
      if ((message.deliveryStatus ? RANK[message.deliveryStatus] : 0) >= RANK[update.status]) continue;
      message.deliveryStatus = update.status;
      if (update.status !== 'nao_entregue') message.deliveredAt ??= update.at;
      changed += 1;
    }
    return changed;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

export class DunningDeliveryService {
  constructor(private readonly deps: { store: DunningDeliveryStore; secrets: DunningReceiptSecrets; now?: () => Date; replies?: DunningReplyHandler }) {}

  /** Confere a origem, acha a empresa pelo id do provedor e grava a entrega. Devolve só contagens. */
  async handle(provider: string, rawBody: Buffer, headers: Readonly<Record<string, string | string[] | undefined>>)
    : Promise<{ received: number; updated: number; optedOut?: number }> {
    if (!(DUNNING_RECEIPT_PROVIDERS as readonly string[]).includes(provider)) throw new DunningReceiptError('DUNNING_RECEIPT_NOT_FOUND');
    const key = provider as DunningReceiptProvider;
    const secret = key === 'zenvia' ? this.deps.secrets.zenviaToken : key === 'meta' ? this.deps.secrets.metaAppSecret : this.deps.secrets.resendWebhookSecret;
    if (!secret) throw new DunningReceiptError('DUNNING_RECEIPT_NOT_CONFIGURED');
    if (!Buffer.isBuffer(rawBody) || rawBody.length > DUNNING_RECEIPT_MAX_BYTES) throw new DunningReceiptError('DUNNING_RECEIPT_INVALID');
    let receipts: DeliveryReceipt[];
    try {
      receipts = key === 'zenvia' ? verifyZenviaStatusCallback(rawBody, headers, secret)
        : key === 'meta' ? verifyMetaStatusCallback(rawBody, headers, secret)
          : verifyResendStatusCallback(rawBody, headers, secret, this.deps.now?.() ?? new Date());
    } catch {
      throw new DunningReceiptError('DUNNING_RECEIPT_INVALID');
    }
    const channel = CHANNEL_OF[key];
    let updated = 0;
    for (const receipt of receipts) {
      const status = DELIVERY_OF[receipt.status];
      if (!status) continue;
      for (const scope of await this.deps.store.messageScopes(channel, receipt.providerMessageId)) {
        updated += await this.deps.store.recordDelivery(scope, { channel, providerMessageId: receipt.providerMessageId, status, at: receipt.at });
      }
    }
    // F3-FIX5: respostas "SAIR" do WhatsApp (o aviso já teve a assinatura conferida acima).
    if (key === 'meta' && this.deps.replies) {
      let optedOut = 0;
      for (const id of metaOptOutReplyIds(rawBody)) optedOut += await this.deps.replies.optOutByReply('whatsapp', id);
      return { received: receipts.length, updated, optedOut };
    }
    return { received: receipts.length, updated };
  }
}
