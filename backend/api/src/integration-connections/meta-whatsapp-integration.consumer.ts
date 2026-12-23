import { META_GRAPH_VERSION } from '../whatsapp/graph-version.js';
import { IntegrationConnectionError } from './integration-connection.errors.js';

import type { IntegrationCredentialSet, IntegrationValidationResult } from './integration-connection.types.js';

export type MetaWhatsAppCredentials = {
  accessToken: string;
  phoneNumberId: string;
  wabaId: string;
  verifyToken: string;
  appSecret: string;
};

type MetaValidationOptions = {
  fetch?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
  apiVersion?: string;
};

const identifierPattern = /^[A-Za-z0-9_-]{1,128}$/u;

export async function validateMetaWhatsAppCredentials(
  raw: IntegrationCredentialSet,
  options: MetaValidationOptions = {},
): Promise<IntegrationValidationResult> {
  const credentials = parseMetaWhatsAppCredentials(raw);
  const fetcher = options.fetch ?? fetch;
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 8_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const version = options.apiVersion ?? META_GRAPH_VERSION;
  const headers = { authorization: `Bearer ${credentials.accessToken}`, accept: 'application/json' };
  try {
    const [phoneResponse, numbersResponse] = await Promise.all([
      fetcher(`https://graph.facebook.com/${version}/${encodeURIComponent(credentials.phoneNumberId)}?fields=id,verified_name,display_phone_number`, { headers, signal, redirect: 'error' }),
      fetcher(`https://graph.facebook.com/${version}/${encodeURIComponent(credentials.wabaId)}/phone_numbers?fields=id&limit=100`, { headers, signal, redirect: 'error' }),
    ]);
    if (!phoneResponse.ok || !numbersResponse.ok) {
      const status = !phoneResponse.ok ? phoneResponse.status : numbersResponse.status;
      throw providerRejected(status);
    }
    const phone = await phoneResponse.json() as { id?: unknown; verified_name?: unknown; display_phone_number?: unknown };
    const numbers = await numbersResponse.json() as { data?: Array<{ id?: unknown }> };
    if (phone.id !== credentials.phoneNumberId || !numbers.data?.some((item) => item.id === credentials.phoneNumberId)) {
      throw new IntegrationConnectionError('META_WHATSAPP_PHONE_SCOPE_MISMATCH', 'The phone number does not belong to the supplied WhatsApp Business Account.', 400);
    }
    return {
      accountLabel: typeof phone.verified_name === 'string' ? phone.verified_name : credentials.phoneNumberId,
      ...(typeof phone.display_phone_number === 'string' ? { phoneNumber: phone.display_phone_number } : {}),
    };
  } catch (error) {
    if (error instanceof IntegrationConnectionError) throw error;
    throw new IntegrationConnectionError(
      timeout.aborted ? 'INTEGRATION_VALIDATION_TIMEOUT' : 'INTEGRATION_PROVIDER_UNREACHABLE',
      timeout.aborted ? 'Integration validation timed out.' : 'Integration provider could not be reached.',
      timeout.aborted ? 504 : 502,
    );
  }
}

export function parseMetaWhatsAppCredentials(raw: IntegrationCredentialSet): MetaWhatsAppCredentials {
  const accessToken = requiredSecret(raw.accessToken, 16, 'access token');
  const verifyToken = requiredSecret(raw.verifyToken, 16, 'verify token');
  const appSecret = requiredSecret(raw.appSecret, 16, 'app secret');
  const phoneNumberId = requiredIdentifier(raw.phoneNumberId, 'phone number id');
  const wabaId = requiredIdentifier(raw.wabaId, 'WABA id');
  return { accessToken, phoneNumberId, wabaId, verifyToken, appSecret };
}

function requiredSecret(value: string | undefined, minimum: number, label: string): string {
  const normalized = value?.trim() ?? '';
  if (normalized.length < minimum || normalized.length > 8192) {
    throw new IntegrationConnectionError('META_WHATSAPP_CREDENTIAL_INVALID', `Meta WhatsApp ${label} is invalid.`, 400);
  }
  return normalized;
}

function requiredIdentifier(value: string | undefined, label: string): string {
  const normalized = value?.trim() ?? '';
  if (!identifierPattern.test(normalized)) {
    throw new IntegrationConnectionError('META_WHATSAPP_CREDENTIAL_INVALID', `Meta WhatsApp ${label} is invalid.`, 400);
  }
  return normalized;
}

function providerRejected(status: number): IntegrationConnectionError {
  return new IntegrationConnectionError(
    status === 401 ? 'INTEGRATION_CREDENTIAL_REJECTED' : status === 403 ? 'INTEGRATION_PROVIDER_PERMISSION_DENIED' : 'INTEGRATION_PROVIDER_REJECTED',
    'Integration provider rejected the validation request.',
    status === 401 || status === 403 ? 400 : 502,
  );
}
