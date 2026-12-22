import { createHash } from 'node:crypto';

import { META_GRAPH_VERSION } from '../../whatsapp/graph-version.js';
import { BoundedRotationVerifierAdapter, hashRotationVerifierAccount } from './rotation-verifier.runtime.js';
import { requireProviderWebhookEvidence } from './provider-webhook-evidence.client.js';

import type { ProviderWebhookEvidenceClient } from './provider-webhook-evidence.client.js';
import type { RotationVerifierContext, RotationVerifierProbeEvidence } from './rotation-verifier.contracts.js';

type GraphObject = { id?: unknown; display_phone_number?: unknown; verified_name?: unknown };
type GraphList = { data?: unknown };

const componentCandidates = [
  'META_APP_SECRET',
  'WHATSAPP_APP_SECRET',
  'WHATSAPP_ACCESS_TOKEN',
  'WHATSAPP_VERIFY_TOKEN',
] as const;

export class MetaWhatsAppRotationVerifier extends BoundedRotationVerifierAdapter {
  readonly id = 'meta-whatsapp-provider';
  readonly scope = 'meta-whatsapp' as const;
  readonly componentKeys: readonly string[];
  readonly providerAccountHash: string;

  constructor(
    private readonly env: Readonly<Record<string, string | undefined>>,
    private readonly webhookEvidence: ProviderWebhookEvidenceClient,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    super();
    this.componentKeys = componentCandidates.filter((key) => Boolean(env[key]?.trim()));
    if (this.componentKeys.length === 0) throw new Error('META_WHATSAPP_PROVIDER_CREDENTIALS_REQUIRED');
    required(env, 'WHATSAPP_ACCESS_TOKEN');
    const phoneNumberId = required(env, 'WHATSAPP_PHONE_NUMBER_ID');
    const wabaId = required(env, 'WHATSAPP_BUSINESS_ACCOUNT_ID');
    this.providerAccountHash = hashRotationVerifierAccount(`meta:${wabaId}:${phoneNumberId}`);
  }

  protected async probe(signal: AbortSignal, context: RotationVerifierContext): Promise<RotationVerifierProbeEvidence> {
    const version = normalizedVersion(this.env.WHATSAPP_API_VERSION);
    const token = required(this.env, 'WHATSAPP_ACCESS_TOKEN');
    const phoneNumberId = required(this.env, 'WHATSAPP_PHONE_NUMBER_ID');
    const wabaId = required(this.env, 'WHATSAPP_BUSINESS_ACCOUNT_ID');
    const headers = { authorization: `Bearer ${token}`, accept: 'application/json' };
    const phone = await graphJson<GraphObject>(await this.fetcher(
      `https://graph.facebook.com/${version}/${encodeURIComponent(phoneNumberId)}?fields=id,display_phone_number,verified_name`,
      { method: 'GET', headers, redirect: 'error', signal },
    ));
    if (phone.id !== phoneNumberId || typeof phone.display_phone_number !== 'string') throw new Error('META_WHATSAPP_PHONE_PROBE_REJECTED');
    const subscriptions = await graphJson<GraphList>(await this.fetcher(
      `https://graph.facebook.com/${version}/${encodeURIComponent(wabaId)}/subscribed_apps`,
      { method: 'GET', headers, redirect: 'error', signal },
    ));
    if (!Array.isArray(subscriptions.data) || subscriptions.data.length === 0) throw new Error('META_WHATSAPP_SUBSCRIPTION_PROBE_REJECTED');

    const webhookKeys = this.componentKeys.filter((key) => key !== 'WHATSAPP_ACCESS_TOKEN');
    const webhookProof = await requireProviderWebhookEvidence(this.webhookEvidence, 'meta-whatsapp', webhookKeys, context);
    return {
      code: 'META_WHATSAPP_API_AND_WEBHOOKS_VERIFIED',
      providerAccountHash: hashRotationVerifierAccount(`meta:${wabaId}:${phoneNumberId}`),
      evidenceMaterialHash: createHash('sha256').update(JSON.stringify({
        phoneIdHash: createHash('sha256').update(phoneNumberId).digest('hex'),
        subscriptionCount: subscriptions.data.length,
        webhookProof,
      })).digest('hex'),
    };
  }
}
function required(env: Readonly<Record<string, string | undefined>>, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new Error(`META_WHATSAPP_CONFIGURATION_REQUIRED_${key}`);
  return value;
}

function normalizedVersion(value: string | undefined): string {
  const version = value?.trim() || META_GRAPH_VERSION;
  if (!/^v\d{1,2}\.\d{1,2}$/u.test(version)) throw new Error('META_WHATSAPP_API_VERSION_INVALID');
  return version;
}

async function graphJson<T extends Record<string, unknown>>(response: Response): Promise<T> {
  if (!response.ok || !response.headers.get('content-type')?.toLowerCase().includes('application/json')) {
    throw new Error('META_WHATSAPP_GRAPH_PROBE_REJECTED');
  }
  const raw = await response.text();
  if (Buffer.byteLength(raw, 'utf8') > 65_536) throw new Error('META_WHATSAPP_GRAPH_RESPONSE_TOO_LARGE');
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('META_WHATSAPP_GRAPH_RESPONSE_INVALID');
  return parsed as T;
}
