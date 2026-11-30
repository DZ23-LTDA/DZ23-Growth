import { Client } from 'pg';

import { EVIDENCE_READ_ONLY_SQL, readEvidenceDatabaseUrl } from './evidence-database-url.js';

type Provider = 'meta_whatsapp' | 'evolution';

type RouteRow = {
  provider: string;
  channel_key: string;
  tenant_id: string;
  company_id: string | null;
  auto_reply_enabled: boolean;
  status: string;
};

type ConversationRow = {
  direction: string;
  status: string;
  message_id: string;
  contact_wa_id: string;
  created_at: Date | string;
};

type QueueRow = {
  status: string;
  message_id: string;
  delivery_reason_code: string | null;
};

type InboxRow = {
  id: string;
  message_count: number;
  updated_at: Date | string;
};

type Options = {
  provider: Provider;
  channelKey: string;
  sinceMinutes: number;
  messageId?: string;
  apiUrl?: string;
  adminBearer?: string;
  checkMetaUnsigned: boolean;
};

// F0-B7: lê várias empresas — migrador (política irrestrita) em sessão só de leitura.
const evidenceDatabase = readEvidenceDatabaseUrl(process.env);

if (!evidenceDatabase.ok) {
  console.error(JSON.stringify({
    ok: false,
    code: evidenceDatabase.code,
    message: 'Run inside the API runtime or provide DATABASE_MIGRATION_URL through the secure environment.',
  }, null, 2));
  process.exit(1);
}

const options = readOptions(process.argv.slice(2), process.env);
const client = new Client({ connectionString: evidenceDatabase.url });

try {
  await client.connect();
  await client.query(EVIDENCE_READ_ONLY_SQL);
  const route = await queryRoute(options);
  const conversations = await queryConversations(options, route);
  const queues = await queryQueues(options, route);
  const inboxThreads = await queryInboxThreads(options, route);
  const status = await readRuntimeStatus(options);
  const unsignedMeta = await checkUnsignedMetaWebhook(options);

  const inbound = conversations.some((row) => row.direction === 'in' && row.status === 'received');
  const answered = conversations.some((row) => row.direction === 'out' && row.status === 'answered');
  const latestOutboundStatus = conversations.find((row) => row.direction === 'out')?.status ?? null;
  const deliveryFailures = queues
    .filter((row) => row.delivery_reason_code)
    .map((row) => row.delivery_reason_code as string);
  const routeReady = Boolean(route && route.status === 'active' && route.company_id && route.auto_reply_enabled);
  const inboxUpdated = inboxThreads.length > 0;
  const runtimeReady = runtimeProviderReady(options.provider, status);
  const targetDeliveryFailed = conversations.some((row) => (
    row.direction === 'out'
    && row.status === 'delivery_failed'
    && isTargetMessage(row.message_id, options.messageId)
  ));
  const currentDeliveryBlocked = targetDeliveryFailed || (!answered && conversations.some((row) => row.direction === 'out' && row.status === 'delivery_failed'));
  const ok = routeReady && runtimeReady && inbound && answered && inboxUpdated && !currentDeliveryBlocked;

  console.log(JSON.stringify({
    ok,
    checkedAt: new Date().toISOString(),
    scope: {
      provider: options.provider,
      channelKey: maskId(options.channelKey),
      messageId: options.messageId ? maskId(options.messageId) : 'not_provided',
      sinceMinutes: options.sinceMinutes,
    },
    checks: {
      route: {
        ok: routeReady,
        domain: 'channel_routing',
        found: Boolean(route),
        active: route?.status === 'active',
        companyScoped: Boolean(route?.company_id),
        autoReplyEnabled: Boolean(route?.auto_reply_enabled),
      },
      providerInbound: {
        ok: inbound,
        domain: options.provider === 'meta_whatsapp' ? 'meta_webhook_delivery' : 'evolution_webhook_delivery',
        evidence: inbound ? 'inbound received in sofia_conversation_log' : 'no inbound received in the inspected window',
      },
      sofiaOutbound: {
        ok: answered && !currentDeliveryBlocked,
        domain: 'native_sofia_delivery',
        latestOutboundStatus,
        deliveryFailureReasons: aggregate(deliveryFailures),
      },
      inboxPanel: {
        ok: inboxUpdated,
        domain: 'workspace_records_whatsapp_inbox',
        threads: inboxThreads.length,
      },
      runtimeStatus: status,
      ...(unsignedMeta ? { metaUnsignedWebhook: unsignedMeta } : {}),
    },
    operatorAction: operatorAction({
      provider: options.provider,
      sinceMinutes: options.sinceMinutes,
      routeFound: Boolean(route),
      routeActive: route?.status === 'active',
      companyScoped: Boolean(route?.company_id),
      autoReplyEnabled: Boolean(route?.auto_reply_enabled),
      runtimeReady,
      inbound,
      answered,
      inboxUpdated,
      currentDeliveryBlocked,
      deliveryFailures,
      runtimeStatus: status,
      messageIdProvided: Boolean(options.messageId),
    }),
    evidence: {
      conversations: conversations.map((row) => ({
        direction: row.direction,
        status: row.status,
        messageId: maskId(row.message_id),
        contact: maskPhoneish(row.contact_wa_id),
        createdAt: toIso(row.created_at),
      })),
      humanQueue: queues.map((row) => ({
        status: row.status,
        messageId: maskId(row.message_id),
        ...(row.delivery_reason_code ? { deliveryReasonCode: row.delivery_reason_code } : {}),
      })),
      inboxThreads: inboxThreads.map((row) => ({
        id: maskId(row.id),
        messageCount: row.message_count,
        updatedAt: toIso(row.updated_at),
      })),
    },
    nextChecks: nextChecks({
      provider: options.provider,
      routeReady,
      runtimeReady,
      inbound,
      answered,
      inboxUpdated,
      currentDeliveryBlocked,
      deliveryFailures,
      runtimeStatus: status,
    }),
  }, null, 2));
} catch (error) {
  console.error(JSON.stringify({
    ok: false,
    code: errorCode(error),
    message: 'Sofia WhatsApp smoke failed.',
  }, null, 2));
  process.exitCode = 1;
} finally {
  await client.end().catch(() => undefined);
}

async function queryRoute(options: Options): Promise<RouteRow | undefined> {
  const result = await client.query<RouteRow>(`
    SELECT provider, channel_key, tenant_id::text, company_id::text, auto_reply_enabled, status
    FROM channel_routing
    WHERE deleted_at IS NULL
      AND provider = $1
      AND channel_key = $2
    ORDER BY updated_at DESC
    LIMIT 1
  `, [options.provider, options.channelKey]);
  return result.rows[0];
}

async function queryConversations(options: Options, route: RouteRow | undefined): Promise<ConversationRow[]> {
  const params: unknown[] = [options.sinceMinutes, options.provider];
  const filters = [
    'deleted_at IS NULL',
    'created_at >= now() - ($1::int * interval \'1 minute\')',
    'provider = $2',
  ];
  addRouteFilters(filters, params, route);
  addMessageFilter(filters, params, options);

  const result = await client.query<ConversationRow>(`
    SELECT direction, status, message_id, contact_wa_id, created_at
    FROM sofia_conversation_log
    WHERE ${filters.join(' AND ')}
    ORDER BY created_at DESC
    LIMIT 40
  `, params);
  return result.rows;
}

async function queryQueues(options: Options, route: RouteRow | undefined): Promise<QueueRow[]> {
  const params: unknown[] = [options.sinceMinutes];
  const filters = ['deleted_at IS NULL', 'created_at >= now() - ($1::int * interval \'1 minute\')'];
  addRouteFilters(filters, params, route);
  addMessageFilter(filters, params, options);

  const result = await client.query<QueueRow>(`
    SELECT status, message_id,
      CASE
        WHEN reason = 'error'
          AND message_text LIKE 'Falha de entrega no canal %: %'
        THEN regexp_replace(
          message_text,
          '^Falha de entrega no canal [^:]+: ([A-Z0-9_:-]+).*$',
          '\\1'
        )
        ELSE NULL
      END AS delivery_reason_code
    FROM sofia_human_queue
    WHERE ${filters.join(' AND ')}
    ORDER BY created_at DESC
    LIMIT 20
  `, params);
  return result.rows;
}

async function queryInboxThreads(options: Options, route: RouteRow | undefined): Promise<InboxRow[]> {
  const params: unknown[] = [options.sinceMinutes, options.provider, options.channelKey];
  const filters = [
    'deleted_at IS NULL',
    "resource = 'whatsapp'",
    "data ->> 'recordType' = 'inbox_thread'",
    'updated_at >= now() - ($1::int * interval \'1 minute\')',
    "data ->> 'provider' = $2",
    "data ->> 'channelKey' = $3",
  ];
  if (route?.tenant_id) {
    params.push(route.tenant_id);
    filters.push(`tenant_id::text = $${params.length}`);
  }
  if (route?.company_id) {
    params.push(route.company_id);
    filters.push(`company_id::text = $${params.length}`);
  }
  if (options.messageId) {
    params.push(JSON.stringify([{ id: options.messageId }]));
    filters.push(`data -> 'messages' @> $${params.length}::jsonb`);
  }

  const result = await client.query<InboxRow>(`
    SELECT id::text,
      COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(data -> 'messages') = 'array' THEN data -> 'messages' ELSE '[]'::jsonb END), 0) AS message_count,
      updated_at
    FROM workspace_records
    WHERE ${filters.join(' AND ')}
    ORDER BY updated_at DESC
    LIMIT 10
  `, params);
  return result.rows;
}

async function readRuntimeStatus(options: Options): Promise<Record<string, unknown>> {
  if (!options.apiUrl || !options.adminBearer) {
    return { checked: false, reason: 'DZ23_API_URL and DZ23_ADMIN_BEARER not provided' };
  }

  try {
    const response = await fetch(`${options.apiUrl.replace(/\/+$/u, '')}/api/whatsapp/status`, {
      headers: {
        authorization: `Bearer ${options.adminBearer}`,
        accept: 'application/json',
      },
    });
    if (!response.ok) {
      return { checked: true, ok: false, status: response.status };
    }

    const body = await response.json() as Record<string, unknown>;
    const data = typeof body.data === 'object' && body.data ? body.data as Record<string, unknown> : body;
    return summarizeRuntimeStatus(options.provider, data);
  } catch (error) {
    return { checked: true, ok: false, errorCode: errorCode(error) };
  }
}

async function checkUnsignedMetaWebhook(options: Options): Promise<Record<string, unknown> | undefined> {
  if (options.provider !== 'meta_whatsapp' || !options.checkMetaUnsigned || !options.apiUrl) {
    return undefined;
  }

  try {
    const response = await fetch(`${options.apiUrl.replace(/\/+$/u, '')}/api/webhooks/meta/whatsapp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ object: 'whatsapp_business_account', entry: [] }),
    });
    return {
      checked: true,
      ok: response.status === 401,
      status: response.status,
      expectation: '401 when WHATSAPP_APP_SECRET signature validation is configured',
    };
  } catch (error) {
    return { checked: true, ok: false, errorCode: errorCode(error) };
  }
}

function addRouteFilters(filters: string[], params: unknown[], route: RouteRow | undefined): void {
  if (!route) {
    return;
  }
  params.push(route.tenant_id);
  filters.push(`tenant_id::text = $${params.length}`);
  if (route.company_id) {
    params.push(route.company_id);
    filters.push(`company_id::text = $${params.length}`);
  }
}

function addMessageFilter(filters: string[], params: unknown[], options: Options): void {
  if (!options.messageId) {
    return;
  }
  params.push(options.messageId);
  const messageParam = params.length;
  filters.push(`(message_id = $${messageParam} OR message_id = CONCAT($${messageParam}::text, ':delivery_failed'))`);
}

function summarizeRuntimeStatus(provider: Provider, data: Record<string, unknown>): Record<string, unknown> {
  const sofia = objectAt(data, 'sofia');
  const routes = objectAt(sofia, 'routes');
  if (provider === 'evolution') {
    const evolution = objectAt(data, 'evolution');
    const connection = objectAt(evolution, 'connection');
    const route = objectAt(routes, 'evolution');
    return {
      checked: true,
      provider,
      configured: Boolean(evolution?.configured),
      connected: Boolean(connection?.connected),
      connectionState: typeof connection?.state === 'string' ? connection.state : 'unknown',
      routeActive: Boolean(route?.active),
      routeCompanyScoped: Boolean(route?.companyScoped),
      inboundCanReply: Boolean(sofia?.inboundCanReply),
    };
  }

  const meta = objectAt(data, 'meta');
  const route = objectAt(routes, 'meta');
  return {
    checked: true,
    provider,
    configured: Boolean(meta?.configured),
    outboundConfigured: Boolean(meta?.outboundConfigured),
    signatureValidationConfigured: Boolean(meta?.signatureValidationConfigured),
    routeActive: Boolean(route?.active),
    routeCompanyScoped: Boolean(route?.companyScoped),
    inboundCanReply: Boolean(sofia?.inboundCanReply),
  };
}

function nextChecks(input: {
  provider: Provider;
  routeReady: boolean;
  runtimeReady: boolean;
  inbound: boolean;
  answered: boolean;
  inboxUpdated: boolean;
  currentDeliveryBlocked: boolean;
  deliveryFailures: string[];
  runtimeStatus: Record<string, unknown>;
}): string[] {
  return [
    ...(!input.routeReady ? ['fix active company-scoped channel_routing route with auto_reply_enabled=true'] : []),
    ...(!input.runtimeReady ? [runtimeProviderNextCheck(input.provider, input.runtimeStatus)] : []),
    ...(!input.inbound ? [input.provider === 'meta_whatsapp'
      ? 'validate Meta app subscription, official number status and signed webhook delivery'
      : 'validate Evolution webhook URL/secret and send a real external customer message'] : []),
    ...(input.currentDeliveryBlocked ? [`fix provider outbound delivery: ${input.deliveryFailures[0] ?? 'inspect API/Evolution logs by request time'}`] : []),
    ...(!input.answered ? ['confirm Sofia outbound answered in sofia_conversation_log for the target message'] : []),
    ...(!input.inboxUpdated ? ['validate workspace_records whatsapp inbox_thread for the same tenant/company/contact'] : []),
    ...(input.runtimeStatus.checked === false ? ['optionally rerun with DZ23_API_URL and DZ23_ADMIN_BEARER for provider config/status checks'] : []),
  ];
}

function runtimeProviderReady(provider: Provider, runtimeStatus: Record<string, unknown>): boolean {
  if (runtimeStatus.checked === false) {
    return true;
  }
  if (provider === 'evolution') {
    return runtimeStatus.configured === true
      && runtimeStatus.connected === true
      && runtimeStatus.connectionState === 'open'
      && runtimeStatus.routeActive === true
      && runtimeStatus.routeCompanyScoped === true
      && runtimeStatus.inboundCanReply === true;
  }
  return runtimeStatus.configured === true
    && runtimeStatus.outboundConfigured === true
    && runtimeStatus.routeActive === true
    && runtimeStatus.routeCompanyScoped === true
    && runtimeStatus.inboundCanReply === true;
}

function runtimeProviderNextCheck(provider: Provider, runtimeStatus: Record<string, unknown>): string {
  if (provider === 'evolution') {
    const state = typeof runtimeStatus.connectionState === 'string' ? runtimeStatus.connectionState : 'unknown';
    if (state === 'close' || state === 'connecting') {
      return 'EVOLUTION_NOT_OPEN: reconnect or pair the Evolution instance until connectionState=open, then send one real external customer message and rerun this smoke with its provider message id';
    }
    return 'validate Evolution runtime status: configured=true, connected=true, routeActive=true, routeCompanyScoped=true and inboundCanReply=true';
  }
  return 'validate Meta runtime status: configured=true, outboundConfigured=true, routeActive=true, routeCompanyScoped=true and inboundCanReply=true';
}

function operatorAction(input: {
  provider: Provider;
  sinceMinutes: number;
  routeFound: boolean;
  routeActive: boolean;
  companyScoped: boolean;
  autoReplyEnabled: boolean;
  runtimeReady: boolean;
  inbound: boolean;
  answered: boolean;
  inboxUpdated: boolean;
  currentDeliveryBlocked: boolean;
  deliveryFailures: string[];
  runtimeStatus: Record<string, unknown>;
  messageIdProvided: boolean;
}): Record<string, unknown> {
  const rerunCommand = `npm run sofia:whatsapp:smoke -- --provider ${input.provider} --channel-key <channel-key> --message-id <provider-message-id> --since-minutes ${input.sinceMinutes}`;
  if (!input.routeFound) {
    return {
      state: 'route_missing',
      next: 'Create an active channel_routing route for this provider and channelKey before sending another proof message.',
      rerunCommand,
    };
  }
  if (!input.routeActive) {
    return {
      state: 'route_inactive',
      next: 'Reactivate the channel_routing route before sending another proof message.',
      rerunCommand,
    };
  }
  if (!input.companyScoped) {
    return {
      state: 'not_company_scoped',
      next: 'Attach the channel_routing route to a company so Sofia can sync inbox, storage and tenant context safely.',
      rerunCommand,
    };
  }
  if (!input.autoReplyEnabled) {
    return {
      state: 'auto_reply_disabled',
      next: 'Enable auto_reply_enabled for this channel route or handoff will remain manual.',
      rerunCommand,
    };
  }
  if (!input.runtimeReady) {
    return {
      state: 'provider_not_open',
      next: runtimeProviderNextCheck(input.provider, input.runtimeStatus),
      rerunCommand,
    };
  }
  if (!input.inbound) {
    return {
      state: 'waiting_for_real_inbound',
      next: input.provider === 'meta_whatsapp'
        ? 'Send one real external customer message to the official Meta WhatsApp number, confirm provider webhook delivery, then rerun with the provider message id.'
        : 'Send one real external customer message to the paired Evolution WhatsApp instance, confirm the webhook attempt, then rerun with the provider message id.',
      rerunCommand,
    };
  }
  if (input.currentDeliveryBlocked) {
    return {
      state: 'delivery_failed',
      next: `Fix provider outbound delivery for reason ${input.deliveryFailures[0] ?? 'UNKNOWN_DELIVERY_FAILURE'} before declaring real proof OK.`,
      rerunCommand,
    };
  }
  if (!input.answered) {
    return {
      state: 'sofia_not_answered',
      next: 'Inspect Sofia native pipeline logs and human queue for the same masked message id; do not count inbound-only evidence as proof.',
      rerunCommand,
    };
  }
  if (!input.inboxUpdated) {
    return {
      state: 'inbox_sync_skipped',
      next: 'Validate workspace_records whatsapp inbox_thread for the same tenant/company/contact before declaring the admin panel proof complete.',
      rerunCommand,
    };
  }
  return {
    state: input.messageIdProvided ? 'proof_complete_for_message' : 'proof_complete_for_window',
    next: input.messageIdProvided
      ? 'Sanitized proof is complete for the provided provider message id.'
      : 'Window-level proof is present; rerun with a provider message id for release-grade evidence.',
    rerunCommand,
  };
}

function readOptions(args: string[], env: NodeJS.ProcessEnv): Options {
  const provider = clean(readValue(args, '--provider') ?? env.WHATSAPP_PROVIDER);
  if (provider !== 'meta_whatsapp' && provider !== 'evolution') {
    throw new Error('PROVIDER_REQUIRED');
  }
  const channelKey = clean(readValue(args, '--channel-key') ?? env.WHATSAPP_CHANNEL_KEY ?? env.EVOLUTION_INSTANCE_DEFAULT);
  if (!channelKey) {
    throw new Error('CHANNEL_KEY_REQUIRED');
  }

  const options: Options = {
    provider,
    channelKey,
    sinceMinutes: readPositiveInt(readValue(args, '--since-minutes') ?? env.SOFIA_SMOKE_SINCE_MINUTES, 120),
    checkMetaUnsigned: args.includes('--check-meta-unsigned'),
  };

  const messageId = clean(readValue(args, '--message-id') ?? env.WHATSAPP_MESSAGE_ID);
  if (messageId) {
    options.messageId = messageId;
  }
  const apiUrl = clean(readValue(args, '--api-url') ?? env.DZ23_API_URL);
  if (apiUrl) {
    options.apiUrl = apiUrl;
  }
  const adminBearer = clean(readValue(args, '--admin-bearer') ?? env.DZ23_ADMIN_BEARER);
  if (adminBearer) {
    options.adminBearer = adminBearer;
  }

  return options;
}

function readValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function readPositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function clean(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function isTargetMessage(messageId: string, targetMessageId: string | undefined): boolean {
  return Boolean(targetMessageId && (messageId === targetMessageId || messageId === `${targetMessageId}:delivery_failed`));
}

function aggregate(values: string[]): Array<{ reasonCode: string; count: number }> {
  const counts = new Map<string, number>();
  for (const value of values) {
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return Array.from(counts.entries())
    .map(([reasonCode, count]) => ({ reasonCode, count }))
    .sort((left, right) => right.count - left.count || left.reasonCode.localeCompare(right.reasonCode));
}

function objectAt(value: unknown, key: string): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const nested = (value as Record<string, unknown>)[key];
  return nested && typeof nested === 'object' ? nested as Record<string, unknown> : undefined;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function maskId(value: string): string {
  if (value.length <= 10) return '***';
  return `${value.slice(0, 6)}...${value.slice(-4)}`;
}

function maskPhoneish(value: string): string {
  const compact = value.replace(/[^0-9a-z@._-]/giu, '');
  if (compact.length <= 8) return '***';
  return `${compact.slice(0, 4)}***${compact.slice(-4)}`;
}

function errorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return String(error.code);
  }
  if (error instanceof Error && error.message) {
    return error.message.replace(/[^A-Z0-9_]+/giu, '_').toUpperCase();
  }
  return 'SOFIA_WHATSAPP_SMOKE_FAILED';
}
