/**
 * F4-D2: aviso (webhook/"gatilho") da Focus NFe. Pela documentação pública (`docs_webhooks.md`,
 * `reference_criar_webhook.md`), o gatilho é cadastrado com `authorization` + `authorization_header` e a Focus
 * manda esse valor no cabeçalho escolhido; o corpo traz "os mesmos dados da consulta GET do documento".
 *
 * Regras do DZ23 (Regras globais da F4, "Webhooks do provedor"):
 *  - corpo bruto até 256 KB;
 *  - cabeçalho conferido em tempo constante (`timingSafeEqual` sobre o SHA-256 dos dois lados, para não vazar
 *    o tamanho do segredo);
 *  - o corpo NUNCA muda o estado da nota: daqui sai só "consulte a referência X" (`ProviderWebhookNotice`); quem
 *    recebe reconsulta a Focus (`consult`) antes de qualquer mudança. Aviso repetido é idempotente lá na D5.
 * O segredo vem de `FOCUS_NFE_WEBHOOK_AUTH` (junção de ambiente) e nunca aparece em erro, log ou resposta.
 */

import { createHash, timingSafeEqual } from 'node:crypto';

import { ACCESS_KEY_SHAPE } from '../../../../../shared/src/fiscal-keys.js';
import type { DocumentKind, ProviderWebhookNotice } from '../fiscal-provider.port.js';
import { ProviderError } from '../provider-errors.js';

export const FOCUS_WEBHOOK_MAX_BYTES = 256 * 1024;
/** Nome padrão do cabeçalho quando o gatilho é cadastrado sem `authorization_header`. */
export const FOCUS_WEBHOOK_DEFAULT_HEADER = 'authorization';
/** Segredo do aviso: no mínimo 32 caracteres (é comparado a cada aviso recebido). */
export const FOCUS_WEBHOOK_MIN_SECRET_LENGTH = 32;

export interface FocusWebhookConfig {
  /** Valor esperado no cabeçalho (o `authorization` do gatilho). */
  authorization: string;
  /** Nome do cabeçalho (o `authorization_header` do gatilho); padrão `authorization`. */
  headerName?: string;
}

const REFERENCE_PATTERN = /^[A-Za-z0-9_.:=-]{1,100}$/u;

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function rejected(message: string): ProviderError {
  return new ProviderError('FISCAL_PROVIDER_REJECTED', { message });
}

/** Tipo do documento deduzido do corpo, só como dica; `null` quando o corpo não deixa claro. */
function kindFrom(body: Record<string, unknown>): DocumentKind | null {
  const key = typeof body.chave_nfe === 'string' ? body.chave_nfe.replace(/^NFe/u, '') : '';
  if (ACCESS_KEY_SHAPE.test(key)) {
    const model = key.slice(20, 22);
    if (model === '55') return 'nfe';
    if (model === '65') return 'nfce';
  }
  if (typeof body.cnpj_prestador === 'string') return null; // NFS-e municipal ou Nacional: a reconsulta decide.
  return null;
}

export function verifyFocusWebhook(
  config: FocusWebhookConfig | null,
  rawBody: Buffer,
  headers: Readonly<Record<string, string | undefined>>,
): ProviderWebhookNotice {
  if (!config || config.authorization.length < FOCUS_WEBHOOK_MIN_SECRET_LENGTH) {
    throw new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED', {
      message: 'O aviso da Focus NFe não está configurado (FOCUS_NFE_WEBHOOK_AUTH). Nada foi alterado; o DZ23 segue consultando a nota.',
    });
  }
  if (!Buffer.isBuffer(rawBody) || rawBody.byteLength > FOCUS_WEBHOOK_MAX_BYTES) {
    throw rejected('Aviso da Focus NFe recusado: corpo maior que 256 KB.');
  }
  const headerName = (config.headerName ?? FOCUS_WEBHOOK_DEFAULT_HEADER).toLowerCase();
  const received = Object.entries(headers).find(([name]) => name.toLowerCase() === headerName)?.[1];
  // Compara o resumo dos dois lados: tempo constante e sem depender do tamanho do valor recebido.
  if (typeof received !== 'string' || !timingSafeEqual(digest(received), digest(config.authorization))) {
    throw new ProviderError('FISCAL_PROVIDER_CREDENTIAL_REJECTED', {
      message: 'Aviso da Focus NFe recusado: cabeçalho de autorização ausente ou errado.',
    });
  }
  let body: unknown;
  try {
    body = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw rejected('Aviso da Focus NFe recusado: corpo não é JSON.');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw rejected('Aviso da Focus NFe recusado: corpo inválido.');
  const record = body as Record<string, unknown>;
  const reference = typeof record.ref === 'string' ? record.ref : '';
  if (!REFERENCE_PATTERN.test(reference)) throw rejected('Aviso da Focus NFe recusado: sem a referência da nota.');
  // A Focus não documenta id do aviso; o descarte do repetido é pela referência + reconsulta (D5).
  return { reference, type: kindFrom(record), noticeId: null };
}
