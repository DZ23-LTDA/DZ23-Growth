/**
 * F4-D3b (ONB-060): aviso (webhook) do `open_notas_br` v2.
 *
 *  - `X-Notasbr-Signature: t=<epoch>,v1=<hmac>` com HMAC-SHA256 de "{t}.{corpo bruto}"; janela de 300 s;
 *  - dois segredos válidos na rotação (o atual e o anterior), conferidos em tempo constante;
 *  - `X-Notasbr-Delivery` único por entrega (o DZ23 descarta repetido pelo `noticeId`); `sequencia_aviso` crescente por
 *    documento (o DZ23 ignora aviso mais velho que o último aplicado — D5);
 *  - o corpo NUNCA muda estado: daqui sai só "reconsulte a referência X" (`ProviderWebhookNotice`), mais o id da entrega,
 *    a sequência e o tipo do aviso. Aviso sem documento (certificado, serviço) → `AVISO_SEM_DOCUMENTO`.
 * Os segredos vêm da configuração do backend (junção) e nunca aparecem em erro, log ou resposta.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

import type { DocumentKind, ProviderWebhookNotice } from '../../fiscal-provider.port.js';
import { ProviderError } from '../../provider-errors.js';
import { isOpenNotasV2Reference } from './envelope.mapper.js';
import { OpenNotasV2Error } from './errors-v2.js';
import { documentKindFromRoute } from './models/index.js';

export const OPEN_NOTAS_V2_WEBHOOK_TOLERANCE_SECONDS = 300;
export const OPEN_NOTAS_V2_WEBHOOK_MAX_BYTES = 256 * 1024;
/** Segredo do aviso: mínimo de 32 caracteres. */
export const OPEN_NOTAS_V2_WEBHOOK_MIN_SECRET_LENGTH = 32;

export interface OpenNotasV2WebhookConfig {
  /** Segredos válidos: o atual primeiro; o anterior só durante a janela de rotação. */
  secrets: readonly string[];
}

export interface OpenNotasV2WebhookNotice extends ProviderWebhookNotice {
  sequence: number | null;
  event: string | null;
}

const DELIVERY_PATTERN = /^[A-Za-z0-9-]{8,100}$/u;
const EVENT_PATTERN = /^[a-z_]+\.[a-z_]+$/u;

function header(headers: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  const found = Object.entries(headers).find(([key]) => key.toLowerCase() === name);
  return typeof found?.[1] === 'string' ? found[1] : undefined;
}

function credentialRejected(message: string): ProviderError {
  return new ProviderError('FISCAL_PROVIDER_CREDENTIAL_REJECTED', { message: `Aviso do emissor do DZ23 recusado: ${message}.` });
}

function rejected(message: string): ProviderError {
  return new ProviderError('FISCAL_PROVIDER_REJECTED', { message: `Aviso do emissor do DZ23 recusado: ${message}.` });
}

function parseSignature(value: string | undefined): { t: number; signatures: Buffer[] } | null {
  if (!value || value.length > 1_000) return null;
  let t: number | null = null;
  const signatures: Buffer[] = [];
  for (const part of value.split(',')) {
    const [name, item] = part.trim().split('=', 2);
    if (name === 't' && item && /^\d{1,12}$/u.test(item)) t = Number(item);
    if (name === 'v1' && item && /^[0-9a-f]{64}$/u.test(item)) signatures.push(Buffer.from(item, 'hex'));
  }
  return t === null || signatures.length === 0 ? null : { t, signatures };
}

export function verifyOpenNotasV2Webhook(
  config: OpenNotasV2WebhookConfig | null,
  rawBody: Buffer,
  headers: Readonly<Record<string, string | undefined>>,
  now: Date = new Date(),
): OpenNotasV2WebhookNotice {
  const secrets = (config?.secrets ?? []).filter((secret) => typeof secret === 'string' && secret.length >= OPEN_NOTAS_V2_WEBHOOK_MIN_SECRET_LENGTH);
  if (secrets.length === 0) {
    throw new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED', {
      message: 'O aviso do emissor do DZ23 não está configurado (segredo do aviso). Nada foi alterado; o DZ23 segue consultando as notas.',
    });
  }
  if (!Buffer.isBuffer(rawBody) || rawBody.byteLength > OPEN_NOTAS_V2_WEBHOOK_MAX_BYTES) throw rejected('corpo maior que 256 KB');

  const signature = parseSignature(header(headers, 'x-notasbr-signature'));
  if (!signature) throw credentialRejected('assinatura ausente ou fora do formato');
  const nowSeconds = Math.floor(now.getTime() / 1000);
  if (Math.abs(nowSeconds - signature.t) > OPEN_NOTAS_V2_WEBHOOK_TOLERANCE_SECONDS) throw credentialRejected('fora da janela de 300 segundos');
  const signed = Buffer.concat([Buffer.from(`${signature.t}.`, 'utf8'), rawBody]);
  const valid = secrets.some((secret) => {
    const expected = createHmac('sha256', secret).update(signed).digest();
    return signature.signatures.some((received) => received.length === expected.length && timingSafeEqual(received, expected));
  });
  if (!valid) throw credentialRejected('assinatura não confere');

  const delivery = header(headers, 'x-notasbr-delivery');
  if (!delivery || !DELIVERY_PATTERN.test(delivery)) throw rejected('sem identificador da entrega (X-Notasbr-Delivery)');
  const eventHeader = header(headers, 'x-notasbr-event');
  const event = eventHeader && EVENT_PATTERN.test(eventHeader) ? eventHeader : null;

  let body: unknown;
  try {
    body = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw rejected('corpo não é JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw rejected('corpo inválido');
  const record = body as Record<string, unknown>;
  if (record.referencia === undefined || record.referencia === null) {
    throw new OpenNotasV2Error('AVISO_SEM_DOCUMENTO', { message: `Tipo do aviso: ${event ?? 'desconhecido'}.` });
  }
  if (!isOpenNotasV2Reference(record.referencia)) throw rejected('referência fora do formato');
  const sequence = typeof record.sequencia_aviso === 'number' && Number.isSafeInteger(record.sequencia_aviso) && record.sequencia_aviso >= 0
    ? record.sequencia_aviso : null;
  const type: DocumentKind | null = documentKindFromRoute(record.modelo);
  return { reference: record.referencia, type, noticeId: delivery, sequence, event };
}
