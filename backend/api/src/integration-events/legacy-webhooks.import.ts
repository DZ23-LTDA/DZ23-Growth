import { WEBHOOK_SUBSCRIBABLE_EVENTS } from './event-catalog.js';

import type { EncryptedCredentialEnvelope } from '../integration-connections/index.js';

/**
 * F7-B5: o destino como está no cadastro (`workspace_records`, recordType `developer_webhook`), o mesmo de antes da F7: mesmo id, mesma URL,
 * mesmo segredo cifrado. "Importar" é só criar a linha de andamento em `webhook_endpoints`; nada é copiado nem recifrado.
 */
export const WEBHOOK_RECORD_TYPE = 'developer_webhook';
export const WEBHOOK_CREDENTIAL_KEY_ID = 'developer-webhook-v1';
export const WEBHOOK_CREDENTIAL_PROVIDER = 'developer-webhook';

export interface RegisteredWebhook {
  id: string;
  url: string;
  events: readonly string[];
  /** Ligado e de produção: o de ambiente de teste (`sandbox`) só recebe o envio manual. */
  active: boolean;
  timeoutMs: number;
  secretDigest: string;
  secretCredential: EncryptedCredentialEnvelope | null;
  /** Desde quando cada tipo foi escolhido. Sem isso (destino antigo), vale a hora em que o destino foi importado. */
  subscribedAt: Readonly<Record<string, string>>;
  /** Quem cadastrou, ou quem assumiu ao mudar ou religar o destino: é o acesso dela que vale. */
  responsibleId: string | null;
}

export function webhookTimeoutMs(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1_000 && value <= 30_000 ? value : 8_000;
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

export function webhookCredentialEnvelope(value: unknown): EncryptedCredentialEnvelope | null {
  if (!isObject(value)) return null;
  const { version, algorithm, keyId, salt, iv, ciphertext, authTag } = value;
  if (version !== 1 || algorithm !== 'AES-256-GCM') return null;
  if (typeof keyId !== 'string' || typeof salt !== 'string' || typeof iv !== 'string' || typeof ciphertext !== 'string' || typeof authTag !== 'string') return null;
  return keyId && salt && iv && ciphertext && authTag ? { version, algorithm, keyId, salt, iv, ciphertext, authTag } : null;
}

export function registeredWebhook(record: { id: string; createdBy: string | null; createdAt: Date; data: Record<string, unknown> }): RegisteredWebhook | null {
  const { data } = record;
  if (data.recordType !== WEBHOOK_RECORD_TYPE || typeof data.url !== 'string') return null;
  const known: readonly string[] = WEBHOOK_SUBSCRIBABLE_EVENTS;
  const subscribed = isObject(data.subscribedAt) ? Object.entries(data.subscribedAt).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && !Number.isNaN(Date.parse(entry[1]))) : [];
  return {
    id: record.id,
    url: data.url,
    events: Array.isArray(data.events) ? data.events.filter((name): name is string => typeof name === 'string' && known.includes(name)) : [],
    active: data.active !== false && data.environment === 'production',
    timeoutMs: webhookTimeoutMs(data.timeoutMs),
    secretDigest: typeof data.secretDigest === 'string' ? data.secretDigest : '',
    secretCredential: webhookCredentialEnvelope(data.secretCredential),
    subscribedAt: Object.fromEntries(subscribed),
    responsibleId: typeof data.responsibleId === 'string' && data.responsibleId ? data.responsibleId : record.createdBy,
  };
}
