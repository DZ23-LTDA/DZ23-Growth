import { pathToFileURL } from 'node:url';

import { Client } from 'pg';

import { META_GRAPH_VERSION } from '../api/src/whatsapp/graph-version.js';

type Provider = 'meta_whatsapp' | 'evolution';
type ProviderSelection = Provider | 'all';
type ChannelKeySource = 'explicit' | 'tenant_instance' | 'tenant_route' | 'runtime_default' | 'not_configured';

type RouteRow = {
  provider: Provider;
  channel_key: string;
  tenant_id: string;
  company_id: string | null;
  project: string;
  auto_reply_enabled: boolean;
  status: string;
  updated_at: Date | string;
};

type EvolutionTenantInstanceRow = {
  instance_name: string;
};

type ConversationRow = {
  direction: 'in' | 'out';
  status: string;
  message_type: string;
  created_at: Date | string;
};

type DiagnosticsOptions = {
  provider: ProviderSelection;
  sinceMinutes: number;
  tenantId: string;
  companyId: string;
  channelKey?: string;
  messageId?: string;
  liveProviderChecks: boolean;
};

type QueryClient = {
  connect: () => Promise<unknown>;
  end: () => Promise<void>;
  query: <T>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }>;
};

type ProviderRuntimeInput = {
  provider: Provider;
  channelKey?: string;
  env: NodeJS.ProcessEnv;
  fetchImpl: typeof fetch;
  liveProviderChecks: boolean;
};

type ProviderConfigStatus = {
  configured: boolean;
  status: 'configured' | 'partial' | 'not_configured';
  required: Record<string, boolean>;
  optional: Record<string, boolean>;
};

type InstanceStatus = {
  checked: boolean;
  open: boolean | null;
  state: string;
  errorCode?: string;
  operationalBlocker?: string;
  qrPairingRequired?: boolean | null;
  operatorAction?: string;
};

export type EvolutionWebhookStatus = {
  checked: boolean;
  configured: boolean;
  enabled: boolean | null;
  expectedUrlConfigured: boolean;
  headerSecretConfigured: boolean;
  eventsConfigured: boolean;
  errorCode?: string;
};

type ProviderDiagnostic = {
  provider: Provider;
  channelKeyConfigured: boolean;
  channelKeySource: ChannelKeySource;
  providerConfigured: ProviderConfigStatus;
  instanceOpen: InstanceStatus;
  webhookConfigured: EvolutionWebhookStatus | {
    checked: boolean;
    configured: boolean;
    expectedUrlConfigured: boolean;
    signatureValidationConfigured: boolean;
  };
  route: {
    found: boolean;
    status: string;
    companyScoped: boolean;
    autoReplyEnabled: boolean;
    project?: string;
    updatedAt?: string;
  };
  lastInbound: {
    found: boolean;
    status: string;
    messageType?: string;
    createdAt?: string;
  };
  lastOutbound: {
    found: boolean;
    status: string;
    messageType?: string;
    createdAt?: string;
  };
  ok: boolean;
  nextChecks: string[];
};

type DiagnosticsResult = {
  ok: boolean;
  checkedAt: string;
  scope: {
    provider: ProviderSelection;
    sinceMinutes: number;
    tenantCompany: 'configured';
    channelKey: 'configured' | 'not_provided';
    messageId: 'provided' | 'not_provided';
    liveProviderChecks: boolean;
  };
  providers: ProviderDiagnostic[];
};

const expectedEvolutionEvents = ['MESSAGES_UPSERT', 'MESSAGES_UPDATE', 'CONNECTION_UPDATE', 'QRCODE_UPDATED'];

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    printAndExit({
      ok: false,
      code: 'DATABASE_URL_REQUIRED',
      message: 'Run inside the API runtime or provide DATABASE_URL through the secure environment.',
    }, 1);
    return;
  }

  const client = new Client({ connectionString: databaseUrl });
  try {
    const result = await runSofiaWhatsAppDiagnostics({
      args: process.argv.slice(2),
      env: process.env,
      client,
      fetchImpl: fetch,
    });
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.ok ? 0 : 2;
  } catch (error) {
    printAndExit({
      ok: false,
      code: errorCode(error),
      message: 'Sofia WhatsApp diagnostics failed.',
    }, 1);
  }
}

export async function runSofiaWhatsAppDiagnostics(input: {
  args?: string[];
  env: NodeJS.ProcessEnv;
  client: QueryClient;
  fetchImpl?: typeof fetch;
}): Promise<DiagnosticsResult> {
  const options = readOptions(input.args ?? [], input.env);
  const fetchImpl = input.fetchImpl ?? fetch;
  const providers = providersFor(options);

  await input.client.connect();
  try {
    await input.client.query('BEGIN');
    const scopedProviders: Array<{
      provider: Provider;
      channelKey?: string;
      channelKeySource: ChannelKeySource;
      route?: RouteRow;
      lastInbound?: ConversationRow;
      lastOutbound?: ConversationRow;
    }> = [];
    try {
      await input.client.query(
        `SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)`,
        [options.tenantId, options.companyId],
      );
      for (const provider of providers) {
        const initialRoute = await queryRoute(input.client, provider, options.channelKey, options);
        const tenantInstance = provider === 'evolution' && !options.channelKey
          ? await queryEvolutionTenantInstance(input.client, initialRoute)
          : undefined;
        const resolvedChannel = resolveChannelKey(provider, options, initialRoute, input.env, tenantInstance);
        const channelKey = resolvedChannel.value;
        const route = channelKey && channelKey !== initialRoute?.channel_key
          ? await queryRoute(input.client, provider, channelKey, options)
          : initialRoute;
        const [lastInbound, lastOutbound] = await Promise.all([
          queryLastConversation(input.client, provider, route, options, 'in'),
          queryLastConversation(input.client, provider, route, options, 'out'),
        ]);
        scopedProviders.push({
          provider,
          channelKeySource: resolvedChannel.source,
          ...(channelKey ? { channelKey } : {}),
          ...(route ? { route } : {}),
          ...(lastInbound ? { lastInbound } : {}),
          ...(lastOutbound ? { lastOutbound } : {}),
        });
      }
      await input.client.query('COMMIT');
    } catch (error) {
      await input.client.query('ROLLBACK').catch(() => undefined);
      throw error;
    }

    const diagnostics: ProviderDiagnostic[] = [];
    for (const scoped of scopedProviders) {
      const runtime = await readProviderRuntime({
        provider: scoped.provider,
        env: input.env,
        fetchImpl,
        liveProviderChecks: options.liveProviderChecks,
        ...(scoped.channelKey ? { channelKey: scoped.channelKey } : {}),
      });
      diagnostics.push(buildProviderDiagnostic(
        scoped.provider,
        scoped.channelKey,
        scoped.channelKeySource,
        runtime,
        scoped.route,
        scoped.lastInbound,
        scoped.lastOutbound,
      ));
    }

    const result: DiagnosticsResult = {
      ok: diagnostics.every((provider) => provider.ok),
      checkedAt: new Date().toISOString(),
      scope: {
        provider: options.provider,
        sinceMinutes: options.sinceMinutes,
        tenantCompany: 'configured' as const,
        channelKey: options.channelKey ? 'configured' : 'not_provided',
        messageId: options.messageId ? 'provided' : 'not_provided',
        liveProviderChecks: options.liveProviderChecks,
      },
      providers: diagnostics,
    };
    return result;
  } finally {
    await input.client.end().catch(() => undefined);
  }
}

function buildProviderDiagnostic(
  provider: Provider,
  channelKey: string | undefined,
  channelKeySource: ChannelKeySource,
  runtime: {
    providerConfigured: ProviderConfigStatus;
    instanceOpen: InstanceStatus;
    webhookConfigured: ProviderDiagnostic['webhookConfigured'];
  },
  route: RouteRow | undefined,
  lastInbound: ConversationRow | undefined,
  lastOutbound: ConversationRow | undefined,
): ProviderDiagnostic {
  const routeReady = Boolean(route && route.status === 'active' && route.company_id && route.auto_reply_enabled);
  const inboundReady = Boolean(lastInbound);
  const outboundReady = Boolean(lastOutbound && ['answered', 'sent', 'delivered'].includes(lastOutbound.status));
  const instanceReady = provider === 'evolution' ? runtime.instanceOpen.open === true : runtime.instanceOpen.open !== false;
  const ok = runtime.providerConfigured.configured
    && instanceReady
    && runtime.webhookConfigured.configured
    && routeReady
    && inboundReady
    && outboundReady;

  return {
    provider,
    channelKeyConfigured: Boolean(channelKey),
    channelKeySource,
    providerConfigured: runtime.providerConfigured,
    instanceOpen: runtime.instanceOpen,
    webhookConfigured: runtime.webhookConfigured,
    route: route ? {
      found: true,
      status: route.status,
      companyScoped: Boolean(route.company_id),
      autoReplyEnabled: route.auto_reply_enabled,
      project: route.project,
      updatedAt: toIso(route.updated_at),
    } : {
      found: false,
      status: 'missing',
      companyScoped: false,
      autoReplyEnabled: false,
    },
    lastInbound: conversationStatus(lastInbound),
    lastOutbound: conversationStatus(lastOutbound),
    ok,
    nextChecks: nextChecks({
      provider,
      providerConfigured: runtime.providerConfigured.configured,
      instanceReady,
      webhookConfigured: runtime.webhookConfigured.configured,
      routeReady,
      inboundReady,
      outboundReady,
    }),
  };
}

async function readProviderRuntime(input: ProviderRuntimeInput): Promise<{
  providerConfigured: ProviderConfigStatus;
  instanceOpen: InstanceStatus;
  webhookConfigured: ProviderDiagnostic['webhookConfigured'];
}> {
  if (input.provider === 'evolution') {
    const providerConfigured = buildEvolutionConfigStatus(input.env, input.channelKey);
    return {
      providerConfigured,
      instanceOpen: await readEvolutionInstanceStatus(input),
      webhookConfigured: await readEvolutionWebhookStatus(input),
    };
  }

  const providerConfigured = buildMetaConfigStatus(input.env);
  return {
    providerConfigured,
    instanceOpen: await readMetaPhoneStatus(input),
    webhookConfigured: {
      checked: true,
      configured: configured(input.env.API_PUBLIC_URL) && configured(input.env.WHATSAPP_VERIFY_TOKEN),
      expectedUrlConfigured: configured(input.env.API_PUBLIC_URL),
      signatureValidationConfigured: configured(input.env.WHATSAPP_APP_SECRET),
    },
  };
}

export function buildMetaConfigStatus(env: NodeJS.ProcessEnv): ProviderConfigStatus {
  const required = {
    accessToken: configured(env.WHATSAPP_ACCESS_TOKEN),
    phoneNumberId: configured(env.WHATSAPP_PHONE_NUMBER_ID),
    businessAccountId: configured(env.WHATSAPP_BUSINESS_ACCOUNT_ID),
    verifyToken: configured(env.WHATSAPP_VERIFY_TOKEN),
  };
  return {
    configured: allConfigured(required),
    status: statusFromRequired(required),
    required,
    optional: {
      appSecret: configured(env.WHATSAPP_APP_SECRET),
    },
  };
}

export function buildEvolutionConfigStatus(env: NodeJS.ProcessEnv, resolvedInstance?: string): ProviderConfigStatus {
  const apiUrl = readEvolutionApiUrl(env);
  const required = {
    apiUrl: configured(apiUrl),
    apiKey: configured(env.EVOLUTION_API_KEY),
    instanceDefault: configured(resolvedInstance ?? env.EVOLUTION_INSTANCE_DEFAULT),
  };
  return {
    configured: allConfigured(required),
    status: statusFromRequired(required),
    required,
    optional: {
      internalUrl: configured(env.EVOLUTION_INTERNAL_URL),
      webhookSecret: configured(env.EVOLUTION_WEBHOOK_SECRET),
    },
  };
}

async function readMetaPhoneStatus(input: ProviderRuntimeInput): Promise<InstanceStatus> {
  if (!input.liveProviderChecks) {
    return { checked: false, open: null, state: 'not_checked' };
  }

  const accessToken = input.env.WHATSAPP_ACCESS_TOKEN?.trim();
  const phoneNumberId = input.env.WHATSAPP_PHONE_NUMBER_ID?.trim();
  if (!configured(accessToken) || !configured(phoneNumberId)) {
    return { checked: false, open: null, state: 'not_configured' };
  }

  const apiVersion = input.env.WHATSAPP_API_VERSION || input.env.META_API_VERSION || META_GRAPH_VERSION;
  try {
    const response = await input.fetchImpl(
      `https://graph.facebook.com/${apiVersion}/${phoneNumberId}?fields=status`,
      {
        headers: { authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(5_000),
      },
    );
    if (!response.ok) {
      return { checked: true, open: false, state: 'unknown', errorCode: sanitizeMetaStatusError(await response.text()) };
    }
    const body = await response.json() as { status?: string };
    return { checked: true, open: body.status === 'CONNECTED', state: body.status ?? 'unknown' };
  } catch (error) {
    return { checked: true, open: false, state: 'unknown', errorCode: errorCode(error) };
  }
}

async function readEvolutionInstanceStatus(input: ProviderRuntimeInput): Promise<InstanceStatus> {
  if (!input.liveProviderChecks) {
    return { checked: false, open: null, state: 'not_checked' };
  }

  const baseUrl = readEvolutionApiUrl(input.env);
  const apiKey = input.env.EVOLUTION_API_KEY?.trim();
  const instance = input.channelKey ?? input.env.EVOLUTION_INSTANCE_DEFAULT?.trim();
  if (!baseUrl || !apiKey || !instance || !configured(baseUrl) || !configured(apiKey) || !configured(instance)) {
    return { checked: false, open: false, state: 'not_configured' };
  }

  try {
    const response = await input.fetchImpl(
      `${trimTrailingSlash(baseUrl)}/instance/connectionState/${encodeURIComponent(instance)}`,
      {
        headers: { apikey: apiKey, accept: 'application/json' },
        signal: AbortSignal.timeout(5_000),
      },
    );
    if (!response.ok) {
      return { checked: true, open: false, state: 'unknown', errorCode: `EVOLUTION_HTTP_${response.status}` };
    }
    const state = parseEvolutionConnectionState(await response.json());
    return {
      checked: true,
      open: state === 'open',
      state,
      ...evolutionOperationalBlocker(state),
    };
  } catch (error) {
    return { checked: true, open: false, state: 'unknown', errorCode: errorCode(error) };
  }
}

async function readEvolutionWebhookStatus(input: ProviderRuntimeInput): Promise<EvolutionWebhookStatus> {
  if (!input.liveProviderChecks) {
    return {
      checked: false,
      configured: false,
      enabled: null,
      expectedUrlConfigured: configured(input.env.API_PUBLIC_URL),
      headerSecretConfigured: configured(input.env.EVOLUTION_WEBHOOK_SECRET),
      eventsConfigured: false,
    };
  }

  const baseUrl = readEvolutionApiUrl(input.env);
  const apiKey = input.env.EVOLUTION_API_KEY?.trim();
  const instance = input.channelKey ?? input.env.EVOLUTION_INSTANCE_DEFAULT?.trim();
  const expectedUrl = expectedEvolutionWebhookUrl(input.env);
  if (!baseUrl || !apiKey || !instance || !configured(baseUrl) || !configured(apiKey) || !configured(instance)) {
    return {
      checked: false,
      configured: false,
      enabled: null,
      expectedUrlConfigured: false,
      headerSecretConfigured: false,
      eventsConfigured: false,
    };
  }

  try {
    const response = await input.fetchImpl(
      `${trimTrailingSlash(baseUrl)}/webhook/find/${encodeURIComponent(instance)}`,
      {
        headers: { apikey: apiKey, accept: 'application/json' },
        signal: AbortSignal.timeout(5_000),
      },
    );
    if (!response.ok) {
      return {
        checked: true,
        configured: false,
        enabled: null,
        expectedUrlConfigured: false,
        headerSecretConfigured: false,
        eventsConfigured: false,
        errorCode: `EVOLUTION_HTTP_${response.status}`,
      };
    }
    return parseEvolutionWebhookStatus(await response.json(), expectedUrl);
  } catch (error) {
    return {
      checked: true,
      configured: false,
      enabled: null,
      expectedUrlConfigured: false,
      headerSecretConfigured: false,
      eventsConfigured: false,
      errorCode: errorCode(error),
    };
  }
}

export function parseEvolutionConnectionState(body: unknown): string {
  const direct = readString(body, 'state');
  const nested = readNestedString(body, ['instance', 'state']);
  const state = nested ?? direct;
  return state === 'open' || state === 'connecting' || state === 'close' ? state : 'unknown';
}

export function parseEvolutionWebhookStatus(body: unknown, expectedUrl: string): EvolutionWebhookStatus {
  const webhook = findWebhookLikeObject(body);
  const rawUrl = readString(webhook, 'url') ?? readString(webhook, 'webhookUrl') ?? readString(body, 'url');
  const enabled = readBoolean(webhook, 'enabled') ?? readBoolean(body, 'enabled');
  const headers = readRecord(webhook, 'headers') ?? readRecord(body, 'headers');
  const events = readStringArray(webhook, 'events') ?? readStringArray(body, 'events') ?? [];
  const expectedUrlConfigured = Boolean(rawUrl && trimTrailingSlash(rawUrl) === trimTrailingSlash(expectedUrl));
  const headerSecretConfigured = Boolean(headers && Object.keys(headers).some((key) => key.toLowerCase() === 'x-dz23-webhook-secret'));
  const eventsConfigured = expectedEvolutionEvents.every((event) => events.includes(event));
  const enabledOk = enabled !== false;

  return {
    checked: true,
    configured: expectedUrlConfigured && headerSecretConfigured && eventsConfigured && enabledOk,
    enabled: enabled ?? null,
    expectedUrlConfigured,
    headerSecretConfigured,
    eventsConfigured,
  };
}

async function queryRoute(
  client: QueryClient,
  provider: Provider,
  channelKey: string | undefined,
  scope: Pick<DiagnosticsOptions, 'tenantId' | 'companyId'>,
): Promise<RouteRow | undefined> {
  const params: unknown[] = [provider, scope.tenantId, scope.companyId];
  const filters = [
    'deleted_at IS NULL', 'provider = $1',
    'tenant_id::text = $2', 'company_id::text = $3',
  ];
  if (channelKey) {
    params.push(channelKey);
    filters.push(`channel_key = $${params.length}`);
  }

  const result = await client.query<RouteRow>(`
    SELECT provider, channel_key, tenant_id::text, company_id::text, project,
      auto_reply_enabled, status, updated_at
    FROM channel_routing
    WHERE ${filters.join(' AND ')}
    ORDER BY (status = 'active' AND company_id IS NOT NULL AND auto_reply_enabled = true) DESC,
      updated_at DESC
    LIMIT 1
  `, params);
  return result.rows[0];
}

async function queryEvolutionTenantInstance(
  client: QueryClient,
  route: RouteRow | undefined,
): Promise<EvolutionTenantInstanceRow | undefined> {
  if (!route?.company_id) return undefined;

  const result = await client.query<EvolutionTenantInstanceRow>(`
    SELECT instance_name
    FROM evolution_tenant_instances
    WHERE deleted_at IS NULL
      AND tenant_id::text = $1
      AND company_id::text = $2
    ORDER BY (lifecycle_status = 'ready' AND connection_state = 'open') DESC,
      updated_at DESC
    LIMIT 1
  `, [route.tenant_id, route.company_id]);
  return result.rows[0];
}

async function queryLastConversation(
  client: QueryClient,
  provider: Provider,
  route: RouteRow | undefined,
  options: DiagnosticsOptions,
  direction: 'in' | 'out',
): Promise<ConversationRow | undefined> {
  const params: unknown[] = [options.sinceMinutes, provider, direction];
  const filters = [
    'deleted_at IS NULL',
    'created_at >= now() - ($1::int * interval \'1 minute\')',
    'provider = $2',
    'direction = $3',
  ];
  params.push(options.tenantId);
  filters.push(`tenant_id::text = $${params.length}`);
  params.push(options.companyId);
  filters.push(`company_id::text = $${params.length}`);
  if (options.messageId) {
    params.push(options.messageId);
    filters.push(`(message_id = $${params.length} OR message_id = CONCAT($${params.length}::text, ':delivery_failed'))`);
  }

  const result = await client.query<ConversationRow>(`
    SELECT direction, status, message_type, created_at
    FROM sofia_conversation_log
    WHERE ${filters.join(' AND ')}
    ORDER BY created_at DESC
    LIMIT 1
  `, params);
  return result.rows[0];
}

function readOptions(args: string[], env: NodeJS.ProcessEnv): DiagnosticsOptions {
  const provider = clean(readValue(args, '--provider') ?? env.WHATSAPP_PROVIDER ?? 'all');
  if (provider !== 'all' && provider !== 'meta_whatsapp' && provider !== 'evolution') {
    throw new Error('PROVIDER_INVALID');
  }
  const channelKey = clean(readValue(args, '--channel-key') ?? env.WHATSAPP_CHANNEL_KEY);
  const messageId = clean(readValue(args, '--message-id') ?? env.WHATSAPP_MESSAGE_ID);
  const tenantId = clean(readValue(args, '--tenant-id') ?? env.SOFIA_DIAGNOSTICS_TENANT_ID);
  const companyId = clean(readValue(args, '--company-id') ?? env.SOFIA_DIAGNOSTICS_COMPANY_ID);
  if (!tenantId || !companyId || tenantId.length > 160 || companyId.length > 160) {
    throw Object.assign(new Error('SOFIA_DIAGNOSTICS_SCOPE_REQUIRED'), { code: 'SOFIA_DIAGNOSTICS_SCOPE_REQUIRED' });
  }
  const liveProviderChecks = !args.includes('--skip-provider-checks') && env.SOFIA_DIAGNOSTICS_SKIP_PROVIDER_CHECKS !== 'true';
  return {
    provider,
    tenantId,
    companyId,
    sinceMinutes: readPositiveInt(readValue(args, '--since-minutes') ?? env.SOFIA_DIAGNOSTICS_SINCE_MINUTES, 120),
    liveProviderChecks,
    ...(channelKey ? { channelKey } : {}),
    ...(messageId ? { messageId } : {}),
  };
}

function providersFor(options: DiagnosticsOptions): Provider[] {
  return options.provider === 'all' ? ['evolution', 'meta_whatsapp'] : [options.provider];
}

function resolveChannelKey(
  provider: Provider,
  options: DiagnosticsOptions,
  route: RouteRow | undefined,
  env: NodeJS.ProcessEnv,
  tenantInstance?: EvolutionTenantInstanceRow,
): { value?: string; source: ChannelKeySource } {
  if (options.channelKey) return { value: options.channelKey, source: 'explicit' };
  if (provider === 'evolution' && tenantInstance?.instance_name) {
    return { value: tenantInstance.instance_name, source: 'tenant_instance' };
  }
  if (route?.channel_key) return { value: route.channel_key, source: 'tenant_route' };
  const runtimeDefault = clean(provider === 'evolution' ? env.EVOLUTION_INSTANCE_DEFAULT : env.WHATSAPP_PHONE_NUMBER_ID);
  return runtimeDefault
    ? { value: runtimeDefault, source: 'runtime_default' }
    : { source: 'not_configured' };
}

function expectedEvolutionWebhookUrl(env: NodeJS.ProcessEnv): string {
  return `${trimTrailingSlash(env.API_PUBLIC_URL ?? '')}/api/webhooks/evolution/whatsapp`;
}

function readEvolutionApiUrl(env: NodeJS.ProcessEnv): string | undefined {
  return clean(env.EVOLUTION_URL) ?? clean(env.EVOLUTION_API_URL);
}

function conversationStatus(row: ConversationRow | undefined): ProviderDiagnostic['lastInbound'] {
  if (!row) {
    return { found: false, status: 'missing' };
  }
  return {
    found: true,
    status: row.status,
    messageType: row.message_type,
    createdAt: toIso(row.created_at),
  };
}

function nextChecks(input: {
  provider: Provider;
  providerConfigured: boolean;
  instanceReady: boolean;
  webhookConfigured: boolean;
  routeReady: boolean;
  inboundReady: boolean;
  outboundReady: boolean;
}): string[] {
  return [
    ...(!input.providerConfigured ? [`configure required ${input.provider} environment variables`] : []),
    ...(!input.instanceReady && input.provider === 'evolution' ? ['scan the Evolution QR code or complete pairing, then rerun after connectionState=open'] : []),
    ...(!input.instanceReady && input.provider === 'meta_whatsapp' ? ['validate Meta phone status and token permissions'] : []),
    ...(!input.webhookConfigured ? [`configure ${input.provider} webhook to the DZ23 native endpoint`] : []),
    ...(!input.routeReady ? ['fix active company-scoped channel_routing route with auto_reply_enabled=true'] : []),
    ...(!input.inboundReady ? ['send one real external customer message and confirm inbound received'] : []),
    ...(!input.outboundReady ? ['confirm Sofia native outbound answered/sent/delivered'] : []),
  ];
}

function evolutionOperationalBlocker(
  state: string,
): Pick<InstanceStatus, 'errorCode' | 'operationalBlocker' | 'qrPairingRequired' | 'operatorAction'> {
  if (state === 'connecting') {
    return {
      errorCode: 'EVOLUTION_QR_PAIRING_REQUIRED',
      operationalBlocker: 'Evolution instance is connecting; scan the QR code or complete device pairing before expecting inbound/outbound WhatsApp traffic.',
      qrPairingRequired: true,
      operatorAction: 'scan_qr_or_complete_pairing',
    };
  }

  if (state === 'close') {
    return {
      errorCode: 'EVOLUTION_INSTANCE_NOT_OPEN',
      operationalBlocker: 'Evolution instance is closed; reconnect or pair the device until connectionState=open.',
      qrPairingRequired: true,
      operatorAction: 'reconnect_or_scan_qr',
    };
  }

  if (state === 'open') {
    return {
      qrPairingRequired: false,
      operatorAction: 'send_real_external_customer_message',
    };
  }

  return {
    qrPairingRequired: null,
    operatorAction: 'inspect_evolution_connection_state',
  };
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

function configured(value: string | undefined): boolean {
  const normalized = value?.trim();
  return Boolean(normalized && !/^placeholder[-_]/iu.test(normalized));
}

function allConfigured(record: Record<string, boolean>): boolean {
  return Object.values(record).every(Boolean);
}

function statusFromRequired(record: Record<string, boolean>): ProviderConfigStatus['status'] {
  const values = Object.values(record);
  if (values.every(Boolean)) return 'configured';
  if (values.some(Boolean)) return 'partial';
  return 'not_configured';
}

function clean(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/u, '');
}

function findWebhookLikeObject(value: unknown): unknown {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  if (readString(value, 'url') || readString(value, 'webhookUrl')) {
    return value;
  }
  const record = value as Record<string, unknown>;
  for (const key of ['webhook', 'data', 'instance']) {
    const found = findWebhookLikeObject(record[key]);
    if (found) return found;
  }
  return undefined;
}

function readString(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const nested = (value as Record<string, unknown>)[key];
  return typeof nested === 'string' && nested.trim() ? nested.trim() : undefined;
}

function readNestedString(value: unknown, keys: string[]): string | undefined {
  let current = value;
  for (const key of keys) {
    if (!current || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return typeof current === 'string' ? current : undefined;
}

function readBoolean(value: unknown, key: string): boolean | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const nested = (value as Record<string, unknown>)[key];
  return typeof nested === 'boolean' ? nested : undefined;
}

function readRecord(value: unknown, key: string): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const nested = (value as Record<string, unknown>)[key];
  return nested && typeof nested === 'object' && !Array.isArray(nested) ? nested as Record<string, unknown> : undefined;
}

function readStringArray(value: unknown, key: string): string[] | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const nested = (value as Record<string, unknown>)[key];
  return Array.isArray(nested) ? nested.filter((entry): entry is string => typeof entry === 'string') : undefined;
}

function sanitizeMetaStatusError(error: unknown): string {
  if (typeof error === 'string') {
    try {
      const parsed = JSON.parse(error) as { error?: { code?: number; type?: string } };
      if (parsed.error?.code) return `META_GRAPH_${parsed.error.code}`;
      if (parsed.error?.type) return parsed.error.type;
    } catch {
      return 'META_STATUS_UNAVAILABLE';
    }
  }
  return errorCode(error);
}

function errorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return String((error as { code: unknown }).code).replace(/[^A-Z0-9_:-]+/giu, '_').toUpperCase();
  }
  if (error instanceof Error && error.name) {
    return error.name.replace(/[^A-Z0-9_:-]+/giu, '_').toUpperCase();
  }
  return 'SOFIA_WHATSAPP_DIAGNOSTICS_FAILED';
}

function printAndExit(body: unknown, code: number): void {
  console.error(JSON.stringify(body, null, 2));
  process.exitCode = code;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  void main();
}
