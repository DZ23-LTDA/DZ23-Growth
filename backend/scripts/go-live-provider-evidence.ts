import { Client } from 'pg';

import { buildWebhookEventsQuery, readEvidenceScope } from './go-live-provider-evidence.queries.js';
import { EVIDENCE_READ_ONLY_SQL, readEvidenceDatabaseUrl } from './evidence-database-url.js';
import { queryWorkspaceWhatsappEvidence } from './go-live-provider-evidence.workspace-rls.js';

type WebhookEvidenceRow = {
  stripe_event_id: string;
  event_type: string;
  status: string;
  payload_hash: string;
  error_code: string | null;
  processed_at: Date | string | null;
  created_at: Date | string;
};

type OnboardingEvidenceRow = {
  checkout_session_id: string;
  owner_email: string;
  plan_code: string;
  interval: string;
  status: string;
  email_status: string | null;
  tenant_id: string | null;
  company_id: string | null;
  user_id: string | null;
  workspace_id: string | null;
  setup_token_hash: string | null;
  setup_token_consumed_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

type BillingStateRow = {
  tenant_id: string;
  company_id: string;
  plan_code: string | null;
  subscription_status: string | null;
  license_status: string | null;
  subscription_id: string | null;
  license_id: string | null;
};

type ConversationEvidenceRow = {
  provider: string | null;
  direction: string;
  status: string;
  message_type: string;
  contact_wa_id: string;
  message_id: string;
  tenant_id: string;
  company_id: string | null;
  project: string;
  latency_ms: number | null;
  created_at: Date | string;
};

type HumanQueueEvidenceRow = {
  provider?: string | null;
  reason: string;
  status: string;
  contact_wa_id: string;
  message_id: string;
  tenant_id: string;
  company_id: string | null;
  project: string;
  created_at: Date | string;
};

type WorkspaceRecordEvidenceRow = {
  tenant_id: string;
  company_id: string;
  resource: string;
  created_at: Date | string;
  updated_at: Date | string;
};

type EvidenceOptions = {
  sinceMinutes: number;
  scope: 'all' | 'billing' | 'whatsapp';
  checkoutSessionId?: string;
  messageId?: string;
  provider?: string;
};

// F0-B7: lê várias empresas — migrador (política irrestrita) em sessão só de leitura.
const evidenceDatabase = readEvidenceDatabaseUrl(process.env);

if (!evidenceDatabase.ok) {
  console.error(JSON.stringify({
    ok: false,
    code: evidenceDatabase.code,
    message: 'Run this command inside the API runtime or set DATABASE_MIGRATION_URL securely in the execution environment.',
  }, null, 2));
  process.exit(1);
}

const databaseUrl = evidenceDatabase.url;
const client = new Client({ connectionString: databaseUrl });

try {
  const options = readOptions(process.argv.slice(2), process.env);
  await client.connect();
  await client.query(EVIDENCE_READ_ONLY_SQL);
  const [billing, whatsapp] = await Promise.all([
    options.scope === 'whatsapp' ? Promise.resolve(skippedBillingEvidence()) : collectBillingEvidence(options),
    options.scope === 'billing' ? Promise.resolve(skippedWhatsappEvidence()) : collectWhatsappEvidence(options),
  ]);
  const ok = options.scope === 'billing'
    ? billing.ok
    : options.scope === 'whatsapp'
      ? whatsapp.ok
      : billing.ok && whatsapp.ok;

  console.log(JSON.stringify({
    ok,
    checkedAt: new Date().toISOString(),
    window: {
      sinceMinutes: options.sinceMinutes,
      scope: options.scope,
      checkoutSessionId: options.checkoutSessionId ? maskId(options.checkoutSessionId) : 'not_provided',
      messageId: options.messageId ? maskId(options.messageId) : 'not_provided',
      provider: options.provider ?? 'any',
    },
    billing,
    whatsapp,
  }, null, 2));

  if (!ok) {
    process.exitCode = 1;
  }
} catch (error) {
  console.error(JSON.stringify({
    ok: false,
    code: errorCode(error),
    message: 'Provider-origin evidence check failed.',
  }, null, 2));
  process.exitCode = 1;
} finally {
  await client.end().catch(() => undefined);
}

// Cobrança só pelo Stripe (D10): a prova de billing lê os webhooks Stripe processados.
async function collectBillingEvidence(options: EvidenceOptions) {
  const webhookRows = await queryWebhookEvents(options);
  const onboardingRows = await queryOnboarding(options);
  const billingRows = await queryBillingState(onboardingRows);
  const completedWebhook = webhookRows.some((row) => row.status === 'processed');
  const provisionedOnboarding = onboardingRows.some((row) => Boolean(
    row.tenant_id
    && row.company_id
    && row.user_id
    && row.workspace_id
    && row.setup_token_hash
    && !looksLikeRawToken(row.setup_token_hash),
  ));
  const activeBilling = billingRows.some((row) => (
    row.subscription_status === 'active'
    || row.license_status === 'active'
    || row.license_status === 'trialing'
  ));

  return {
    ok: completedWebhook && provisionedOnboarding && activeBilling,
    evidence: {
      completedWebhook,
      provisionedOnboarding,
      activeBilling,
    },
    counts: {
      webhookEvents: webhookRows.length,
      onboardingRequests: onboardingRows.length,
      billingStates: billingRows.length,
    },
    webhookEvents: webhookRows.map((row) => ({
      eventId: maskId(row.stripe_event_id),
      eventType: row.event_type,
      status: row.status,
      payloadHash: maskId(row.payload_hash),
      errorCode: row.error_code ?? null,
      processedAt: toIso(row.processed_at),
      createdAt: toIso(row.created_at),
    })),
    onboarding: onboardingRows.map((row) => ({
      checkoutSessionId: maskId(row.checkout_session_id),
      ownerEmail: maskEmail(row.owner_email),
      planCode: row.plan_code,
      interval: row.interval,
      status: row.status,
      emailStatus: row.email_status ?? 'unknown',
      tenant: present(row.tenant_id),
      company: present(row.company_id),
      user: present(row.user_id),
      workspace: present(row.workspace_id),
      setupTokenHashOnly: Boolean(row.setup_token_hash) && !looksLikeRawToken(row.setup_token_hash),
      setupTokenConsumed: present(row.setup_token_consumed_at),
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    })),
    billing: billingRows.map((row) => ({
      tenantId: maskId(row.tenant_id),
      companyId: maskId(row.company_id),
      planCode: row.plan_code,
      subscriptionStatus: row.subscription_status,
      licenseStatus: row.license_status,
      subscription: present(row.subscription_id),
      license: present(row.license_id),
    })),
    nextProofNeeded: completedWebhook && provisionedOnboarding && activeBilling
      ? []
      : [
        ...(!completedWebhook ? ['provider-origin Stripe processed webhook'] : []),
        ...(!provisionedOnboarding ? ['tenant/company/owner/workspace provisioning'] : []),
        ...(!activeBilling ? ['active subscription or license'] : []),
      ],
  };
}

function skippedBillingEvidence() {
  return {
    ok: true,
    skipped: true,
    reasonCode: 'EVIDENCE_SCOPE_WHATSAPP',
    evidence: {
      completedWebhook: false,
      provisionedOnboarding: false,
      activeBilling: false,
    },
    counts: {
      webhookEvents: 0,
      onboardingRequests: 0,
      billingStates: 0,
    },
    webhookEvents: [],
    onboarding: [],
    billing: [],
    nextProofNeeded: [],
  };
}

async function collectWhatsappEvidence(options: EvidenceOptions) {
  const conversations = await queryConversations(options);
  const queues = await queryHumanQueue(options);
  const workspaceRecords = await queryWorkspaceRecords(options, conversations);
  const inboundReceived = conversations.some((row) => row.direction === 'in' && row.status === 'received');
  const outboundAnswered = conversations.some((row) => row.direction === 'out' && row.status === 'answered');
  const inboxUpdated = workspaceRecords.length > 0;
  const duplicateIgnored = conversations.length > 0
    && new Set(conversations.map((row) => `${row.message_id}:${row.direction}`)).size === conversations.length;

  return {
    ok: inboundReceived && outboundAnswered && inboxUpdated && duplicateIgnored,
    evidence: {
      inboundReceived,
      outboundAnswered,
      inboxUpdated,
      duplicateIgnored,
    },
    counts: {
      conversationLogRows: conversations.length,
      humanQueueRows: queues.length,
      workspaceWhatsappRows: workspaceRecords.length,
    },
    conversationLog: conversations.map((row) => ({
      provider: row.provider ?? 'unknown',
      direction: row.direction,
      status: row.status,
      messageType: row.message_type,
      contact: maskPhoneish(row.contact_wa_id),
      messageId: maskId(row.message_id),
      tenant: present(row.tenant_id),
      company: present(row.company_id),
      project: row.project,
      latencyMs: row.latency_ms,
      createdAt: toIso(row.created_at),
    })),
    humanQueue: queues.map((row) => ({
      reason: row.reason,
      status: row.status,
      contact: maskPhoneish(row.contact_wa_id),
      messageId: maskId(row.message_id),
      tenant: present(row.tenant_id),
      company: present(row.company_id),
      project: row.project,
      createdAt: toIso(row.created_at),
    })),
    workspaceRecords: workspaceRecords.map((row) => ({
      tenant: present(row.tenant_id),
      company: present(row.company_id),
      resource: row.resource,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    })),
    nextProofNeeded: inboundReceived && outboundAnswered && inboxUpdated && duplicateIgnored
      ? []
      : [
        ...(!inboundReceived ? ['provider-origin inbound received'] : []),
        ...(!outboundAnswered ? ['Sofia outbound answered'] : []),
        ...(!inboxUpdated ? ['workspace WhatsApp inbox updated'] : []),
        ...(!duplicateIgnored ? ['dedupe evidence without duplicate rows'] : []),
      ],
  };
}

function skippedWhatsappEvidence() {
  return {
    ok: true,
    skipped: true,
    reasonCode: 'EVIDENCE_SCOPE_BILLING',
    evidence: {
      inboundReceived: false,
      outboundAnswered: false,
      inboxUpdated: false,
      duplicateIgnored: false,
    },
    counts: {
      conversationLogRows: 0,
      humanQueueRows: 0,
      workspaceWhatsappRows: 0,
    },
    conversationLog: [],
    humanQueue: [],
    workspaceRecords: [],
    nextProofNeeded: [],
  };
}

async function queryWebhookEvents(options: EvidenceOptions): Promise<WebhookEvidenceRow[]> {
  const query = buildWebhookEventsQuery(options);
  const result = await client.query<WebhookEvidenceRow>(query.text, query.params);
  return result.rows;
}

async function queryOnboarding(options: EvidenceOptions): Promise<OnboardingEvidenceRow[]> {
  const params: unknown[] = [options.sinceMinutes];
  const filters = ['created_at >= now() - ($1::int * interval \'1 minute\')'];
  if (options.checkoutSessionId) {
    params.push(options.checkoutSessionId);
    filters.push(`checkout_session_id = $${params.length}`);
  }

  const result = await client.query<OnboardingEvidenceRow>(`
    SELECT checkout_session_id, owner_email, plan_code, interval, status, email_status,
      tenant_id, company_id, user_id, workspace_id, setup_token_hash,
      setup_token_consumed_at, created_at, updated_at
    FROM billing_onboarding_requests
    WHERE ${filters.join(' AND ')}
    ORDER BY created_at DESC
    LIMIT 20
  `, params);
  return result.rows;
}

async function queryBillingState(onboardingRows: OnboardingEvidenceRow[]): Promise<BillingStateRow[]> {
  const scopes = onboardingRows
    .filter((row): row is OnboardingEvidenceRow & { tenant_id: string; company_id: string } => Boolean(row.tenant_id && row.company_id))
    .map<[string, string]>((row) => [row.tenant_id, row.company_id]);

  if (scopes.length === 0) {
    return [];
  }

  const values: string[] = [];
  const params: string[] = [];
  for (const [index, [tenantId, companyId]] of scopes.entries()) {
    params.push(tenantId, companyId);
    values.push(`($${index * 2 + 1}, $${index * 2 + 2})`);
  }

  const result = await client.query<BillingStateRow>(`
    WITH scope(tenant_id, company_id) AS (VALUES ${values.join(', ')})
    SELECT scope.tenant_id, scope.company_id, plans.code AS plan_code,
      subscriptions.status AS subscription_status,
      COALESCE(
        licenses.status,
        CASE
          WHEN subscriptions.status IN ('active', 'trialing') THEN subscriptions.status
          WHEN subscriptions.status = 'canceled' THEN 'canceled'
          WHEN subscriptions.status = 'paused' THEN 'suspended'
          WHEN subscriptions.status IN ('past_due', 'unpaid') THEN 'past_due'
          ELSE NULL
        END
      ) AS license_status,
      subscriptions.id::text AS subscription_id,
      licenses.id::text AS license_id
    FROM scope
    LEFT JOIN subscriptions
      ON subscriptions.tenant_id = scope.tenant_id
      AND subscriptions.company_id = scope.company_id
      AND subscriptions.deleted_at IS NULL
    LEFT JOIN plans
      ON plans.id = subscriptions.plan_id
      AND plans.deleted_at IS NULL
    LEFT JOIN licenses
      ON licenses.tenant_id = scope.tenant_id
      AND licenses.company_id = scope.company_id
      AND licenses.deleted_at IS NULL
    ORDER BY subscriptions.created_at DESC NULLS LAST, licenses.created_at DESC NULLS LAST
  `, params);
  return result.rows;
}

async function queryConversations(options: EvidenceOptions): Promise<ConversationEvidenceRow[]> {
  const params: unknown[] = [options.sinceMinutes];
  const filters = [
    'created_at >= now() - ($1::int * interval \'1 minute\')',
    "provider IN ('meta_whatsapp', 'evolution')",
  ];
  if (options.messageId) {
    params.push(options.messageId);
    const messagePlaceholder = `$${params.length}`;
    filters.push(`(
      message_id = ${messagePlaceholder}
      OR raw_event_hash IN (
        SELECT anchor.raw_event_hash
        FROM sofia_conversation_log AS anchor
        WHERE anchor.deleted_at IS NULL
          AND anchor.message_id = ${messagePlaceholder}
          AND anchor.direction = 'in'
          AND anchor.raw_event_hash IS NOT NULL
      )
    )`);
  }
  if (options.provider) {
    params.push(options.provider);
    filters.push(`provider = $${params.length}`);
  }

  const result = await client.query<ConversationEvidenceRow>(`
    SELECT provider, direction, status, message_type, contact_wa_id, message_id,
      tenant_id, company_id, project, latency_ms, created_at
    FROM sofia_conversation_log
    WHERE deleted_at IS NULL
      AND ${filters.join(' AND ')}
    ORDER BY created_at DESC
    LIMIT 40
  `, params);
  return result.rows;
}

async function queryHumanQueue(options: EvidenceOptions): Promise<HumanQueueEvidenceRow[]> {
  const params: unknown[] = [options.sinceMinutes];
  const filters = ['created_at >= now() - ($1::int * interval \'1 minute\')'];
  if (options.messageId) {
    params.push(options.messageId);
    filters.push(`message_id = $${params.length}`);
  }

  const result = await client.query<HumanQueueEvidenceRow>(`
    SELECT reason, status, contact_wa_id, message_id, tenant_id, company_id, project, created_at
    FROM sofia_human_queue
    WHERE deleted_at IS NULL
      AND ${filters.join(' AND ')}
    ORDER BY created_at DESC
    LIMIT 20
  `, params);
  return result.rows;
}

async function queryWorkspaceRecords(
  options: EvidenceOptions,
  conversations: readonly ConversationEvidenceRow[],
): Promise<WorkspaceRecordEvidenceRow[]> {
  return queryWorkspaceWhatsappEvidence({
    connectionString: databaseUrl as string,
    sinceMinutes: options.sinceMinutes,
    scopes: conversations.flatMap((row) => row.company_id
      ? [{ tenantId: row.tenant_id, companyId: row.company_id }]
      : []),
  });
}

function readOptions(args: string[], env: NodeJS.ProcessEnv): EvidenceOptions {
  const sinceMinutes = readPositiveInt(readValue(args, '--since-minutes') ?? env.EVIDENCE_SINCE_MINUTES, 30);
  const scope = readEvidenceScope(readValue(args, '--scope') ?? env.EVIDENCE_SCOPE);
  const checkoutSessionId = clean(readValue(args, '--checkout-session-id') ?? env.CHECKOUT_SESSION_ID);
  const messageId = clean(readValue(args, '--message-id') ?? env.WHATSAPP_MESSAGE_ID);
  const provider = readWhatsappProvider(readValue(args, '--provider') ?? env.WHATSAPP_PROVIDER);
  return {
    sinceMinutes,
    scope,
    ...(checkoutSessionId ? { checkoutSessionId } : {}),
    ...(messageId ? { messageId } : {}),
    ...(provider ? { provider } : {}),
  };
}

function readWhatsappProvider(value: string | undefined): EvidenceOptions['provider'] {
  const provider = clean(value);
  if (!provider) return undefined;
  if (provider !== 'meta_whatsapp' && provider !== 'evolution') {
    throw Object.assign(new Error('Only meta_whatsapp or evolution can be used as WhatsApp evidence providers.'), {
      code: 'WHATSAPP_EVIDENCE_PROVIDER_INVALID',
    });
  }
  return provider;
}

function readValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function readPositiveInt(value: string | undefined, fallback: number): number {
  if (!value) {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function clean(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function present(value: unknown): boolean {
  if (value instanceof Date) {
    return true;
  }
  return typeof value === 'string' ? value.trim().length > 0 : Boolean(value);
}

function toIso(value: Date | string | null): string | null {
  if (!value) {
    return null;
  }
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function maskEmail(value: string): string {
  const [name, domain] = value.split('@');
  if (!name || !domain) {
    return '***';
  }
  return `${name.slice(0, 2)}***@${domain}`;
}

function maskId(value: string): string {
  if (value.length <= 10) {
    return '***';
  }
  return `${value.slice(0, 6)}...${value.slice(-4)}`;
}

function maskPhoneish(value: string): string {
  const compact = value.replace(/[^0-9a-z@._-]/giu, '');
  if (compact.length <= 8) {
    return '***';
  }
  return `${compact.slice(0, 4)}***${compact.slice(-4)}`;
}

function looksLikeRawToken(value: string | null): boolean {
  if (!value) {
    return false;
  }
  return !/^[a-f0-9]{64}$/u.test(value);
}

function errorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return String(error.code);
  }
  return 'GO_LIVE_PROVIDER_EVIDENCE_FAILED';
}
