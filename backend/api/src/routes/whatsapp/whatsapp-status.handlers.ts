import { successResponse } from '../../core/responses.js';
import { requireAuthentication } from '../../security/index.js';
import { META_GRAPH_VERSION } from '../../whatsapp/graph-version.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { SuccessResponse } from '../../core/responses.js';
import type { AppEnv } from '../../config/env.js';
import type { EvolutionConnectionState } from '../../whatsapp/evolution-instance.client.js';
import type { SofiaChannelRoute } from '../../ai/sofia/index.js';
import { type MetaWhatsAppCredentials } from '../../integration-connections/index.js';

type ProviderRuntimeStatus = 'configured' | 'partial' | 'not_configured';

type ProviderStatus = {
  status: ProviderRuntimeStatus;
  configured: boolean;
  webhookUrl: string;
  required: Record<string, boolean>;
  optional: Record<string, boolean>;
};

type SofiaRouteRuntimeStatus = {
  checked: boolean;
  active: boolean;
  companyScoped: boolean;
  project?: string;
  displayName?: string;
};

type WhatsAppRuntimeStatus = {
  management: {
    canManageInstance: boolean;
    reasonCode?: 'ROLE_REQUIRED' | 'COMPANY_CONTEXT_REQUIRED';
  };
  meta: ProviderStatus & {
    apiVersion: string;
    callbackUrl: string;
    outboundConfigured: boolean;
    signatureValidationConfigured: boolean;
    phone: {
      checked: boolean;
      status?: string;
      codeVerificationStatus?: string;
      qualityRating?: string;
      platformType?: string;
      messagingLimitTier?: string;
      errorCode?: string;
    };
  };
  evolution: ProviderStatus & {
    instanceDefaultConfigured: boolean;
    connection: {
      state: EvolutionConnectionState;
      connected: boolean;
      checked: boolean;
      connectedPhoneNumber?: string;
      errorCode?: string;
    };
  };
  sofia: {
    nativePipelineEnabled: boolean;
    inboundCanReply: boolean;
    routes: {
      meta: SofiaRouteRuntimeStatus;
      evolution: SofiaRouteRuntimeStatus;
    };
  };
};

export async function handleWhatsAppRuntimeStatus(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<WhatsAppRuntimeStatus>> {
  requireAuthentication(request);

  const status = buildWhatsAppRuntimeStatus(app.config.env);
  status.management = managementCapability(request);
  const metaConnection = await readTenantMetaConnection(request, app);
  const evolutionInstance = await readTenantEvolutionConnection(request, app);
  if (metaConnection.credentials && metaConnection.webhookPath) {
    const callbackUrl = `${trimTrailingSlash(app.config.get('API_PUBLIC_URL'))}${metaConnection.webhookPath}`;
    status.meta = {
      ...status.meta,
      status: 'configured', configured: true, outboundConfigured: true, signatureValidationConfigured: true,
      webhookUrl: callbackUrl, callbackUrl,
      required: { accessToken: true, phoneNumberId: true, businessAccountId: true, verifyToken: true },
      optional: { appSecret: true },
      phone: await readMetaPhoneStatus(app.config.env, metaConnection.credentials),
    };
  } else {
    status.meta.phone = await readMetaPhoneStatus(app.config.env);
  }
  status.meta.outboundConfigured = status.meta.outboundConfigured && isMetaPhoneOperational(status.meta.phone);
  status.evolution.instanceDefaultConfigured = evolutionInstance.exists;
  status.evolution.connection = evolutionInstance.connection;
  status.sofia.routes = await readSofiaRoutes(app, evolutionInstance.instanceName, metaConnection.credentials?.phoneNumberId);
  status.sofia.inboundCanReply = (
    (status.meta.outboundConfigured && status.sofia.routes.meta.active && status.sofia.routes.meta.companyScoped)
    || (status.evolution.connection.connected && status.sofia.routes.evolution.active && status.sofia.routes.evolution.companyScoped)
  );

  return successResponse(status, request.id);
}

export function buildWhatsAppRuntimeStatus(env: AppEnv): WhatsAppRuntimeStatus {
  const apiBase = trimTrailingSlash(env.API_PUBLIC_URL);
  const metaWebhookUrl = `${apiBase}/api/webhooks/meta/whatsapp`;
  const evolutionWebhookUrl = `${apiBase}/api/webhooks/evolution/whatsapp`;
  const metaRequired = {
    accessToken: configured(env.WHATSAPP_ACCESS_TOKEN),
    phoneNumberId: configured(env.WHATSAPP_PHONE_NUMBER_ID),
    businessAccountId: configured(env.WHATSAPP_BUSINESS_ACCOUNT_ID),
    verifyToken: configured(env.WHATSAPP_VERIFY_TOKEN),
  };
  const metaOptional = {
    appSecret: configured(env.WHATSAPP_APP_SECRET),
  };
  const evolutionRequired = {
    apiUrl: configured(env.EVOLUTION_URL),
    apiKey: configured(env.EVOLUTION_API_KEY),
  };
  const evolutionOptional = {
    internalUrl: configured(env.EVOLUTION_INTERNAL_URL),
    webhookSecret: configured(env.EVOLUTION_WEBHOOK_SECRET),
    instanceDefault: configured(env.EVOLUTION_INSTANCE_DEFAULT),
  };
  const metaOutboundConfigured = metaRequired.accessToken && metaRequired.phoneNumberId;
  const evolutionOutboundConfigured = allConfigured(evolutionRequired) && evolutionOptional.instanceDefault;

  return {
    management: {
      canManageInstance: false,
      reasonCode: 'COMPANY_CONTEXT_REQUIRED',
    },
    meta: {
      status: statusFromRequired(metaRequired),
      configured: allConfigured(metaRequired),
      webhookUrl: metaWebhookUrl,
      callbackUrl: metaWebhookUrl,
      apiVersion: env.WHATSAPP_API_VERSION || env.META_API_VERSION || META_GRAPH_VERSION,
      required: metaRequired,
      optional: metaOptional,
      outboundConfigured: metaOutboundConfigured,
      signatureValidationConfigured: metaOptional.appSecret,
      phone: {
        checked: false,
      },
    },
    evolution: {
      status: statusFromRequired(evolutionRequired),
      configured: allConfigured(evolutionRequired),
      webhookUrl: evolutionWebhookUrl,
      required: evolutionRequired,
      optional: evolutionOptional,
      instanceDefaultConfigured: evolutionOptional.instanceDefault,
      connection: {
        state: 'unknown',
        connected: false,
        checked: false,
      },
    },
    sofia: {
      nativePipelineEnabled: true,
      inboundCanReply: metaOutboundConfigured || evolutionOutboundConfigured,
      routes: {
        meta: {
          checked: false,
          active: false,
          companyScoped: false,
        },
        evolution: {
          checked: false,
          active: false,
          companyScoped: false,
        },
      },
    },
  };
}

function managementCapability(request: FastifyRequest): WhatsAppRuntimeStatus['management'] {
  const membership = request.membershipContext;
  const companyId = membership?.companyId
    ?? (membership?.allowedCompanyIds.length === 1 ? membership.allowedCompanyIds[0] : undefined);
  if (!membership || !companyId || !membership.allowedCompanyIds.includes(companyId)) {
    return { canManageInstance: false, reasonCode: 'COMPANY_CONTEXT_REQUIRED' };
  }

  const canManageCompany = membership.companyId === companyId
    && (membership.companyRole === 'company_owner' || membership.companyRole === 'company_admin');
  const canManageTenant = membership.tenantRole === 'tenant_owner'
    || membership.tenantRole === 'tenant_admin'
    || membership.tenantRole === 'platform_owner';
  return canManageCompany || canManageTenant
    ? { canManageInstance: true }
    : { canManageInstance: false, reasonCode: 'ROLE_REQUIRED' };
}

async function readSofiaRoutes(
  app: FastifyInstance,
  evolutionChannelKey?: string,
  managedMetaChannelKey?: string,
): Promise<WhatsAppRuntimeStatus['sofia']['routes']> {
  const metaChannelKey = managedMetaChannelKey ?? app.config.get('WHATSAPP_PHONE_NUMBER_ID')?.trim();

  const [metaRoute, evolutionRoute] = await Promise.all([
    metaChannelKey && configured(metaChannelKey)
      ? app.sofiaOrchestrator.resolveRoute('meta_whatsapp', metaChannelKey).catch(() => undefined)
      : Promise.resolve(undefined),
    evolutionChannelKey && configured(evolutionChannelKey)
      ? app.sofiaOrchestrator.resolveRoute('evolution', evolutionChannelKey).catch(() => undefined)
      : Promise.resolve(undefined),
  ]);

  return {
    meta: routeStatus(Boolean(metaChannelKey && configured(metaChannelKey)), metaRoute),
    evolution: routeStatus(Boolean(evolutionChannelKey && configured(evolutionChannelKey)), evolutionRoute),
  };
}

async function readTenantMetaConnection(_request: FastifyRequest, _app: FastifyInstance): Promise<{ credentials?: MetaWhatsAppCredentials; webhookPath?: string }> {
  // The central support Meta number is never resolved through a tenant company scope.
  return {};
}

async function readTenantEvolutionConnection(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<{
  exists: boolean;
  instanceName?: string;
  connection: WhatsAppRuntimeStatus['evolution']['connection'];
}> {
  const membership = request.membershipContext;
  const tenantId = membership?.tenantId;
  const companyId = membership?.companyId
    ?? (membership?.allowedCompanyIds.length === 1 ? membership.allowedCompanyIds[0] : undefined);

  if (!tenantId || !companyId || !membership.allowedCompanyIds.includes(companyId)) {
    return {
      exists: false,
      connection: { state: 'unknown', connected: false, checked: false },
    };
  }

  try {
    const result = await app.evolutionTenantInstances.observeState({ tenantId, companyId });
    return {
      exists: result.exists,
      ...(result.exists ? { instanceName: result.instance.instanceName } : {}),
      connection: {
        state: result.state,
        connected: result.connected,
        checked: result.exists,
        ...(result.connectedPhoneNumber ? { connectedPhoneNumber: result.connectedPhoneNumber } : {}),
      },
    };
  } catch (error) {
    return {
      exists: true,
      connection: {
        state: 'unknown',
        connected: false,
        checked: true,
        errorCode: error instanceof Error ? error.name : 'EVOLUTION_STATUS_FAILED',
      },
    };
  }
}

function routeStatus(checked: boolean, route: SofiaChannelRoute | undefined): SofiaRouteRuntimeStatus {
  return {
    checked,
    active: Boolean(route),
    companyScoped: Boolean(route?.companyId),
    ...(route?.project ? { project: route.project } : {}),
    ...(route?.displayName ? { displayName: route.displayName } : {}),
  };
}

export function isMetaPhoneOperational(phone: WhatsAppRuntimeStatus['meta']['phone']): boolean {
  return phone.checked === true
    && !phone.errorCode
    && phone.status === 'CONNECTED';
}

export async function readMetaPhoneStatus(env: AppEnv, managed?: MetaWhatsAppCredentials): Promise<WhatsAppRuntimeStatus['meta']['phone']> {
  const accessToken = managed?.accessToken ?? env.WHATSAPP_ACCESS_TOKEN?.trim();
  const phoneNumberId = managed?.phoneNumberId ?? env.WHATSAPP_PHONE_NUMBER_ID?.trim();
  const apiVersion = env.WHATSAPP_API_VERSION || env.META_API_VERSION || META_GRAPH_VERSION;

  if (
    !accessToken || !phoneNumberId
    || !configured(accessToken)
    || !configured(phoneNumberId)
  ) {
    return { checked: false };
  }

  const fields = [
    'status',
    'code_verification_status',
    'quality_rating',
    'platform_type',
    'messaging_limit_tier',
  ].join(',');

  try {
    const response = await fetch(
      `https://graph.facebook.com/${apiVersion}/${phoneNumberId}?fields=${encodeURIComponent(fields)}`,
      {
        headers: {
          authorization: `Bearer ${accessToken}`,
        },
        signal: AbortSignal.timeout(5_000),
      },
    );

    if (!response.ok) {
      return {
        checked: true,
        errorCode: sanitizeMetaStatusError(await response.text()),
      };
    }

    const body = await response.json() as {
      status?: string;
      code_verification_status?: string;
      quality_rating?: string;
      platform_type?: string;
      messaging_limit_tier?: string;
    };

    return {
      checked: true,
      ...(body.status ? { status: body.status } : {}),
      ...(body.code_verification_status ? { codeVerificationStatus: body.code_verification_status } : {}),
      ...(body.quality_rating ? { qualityRating: body.quality_rating } : {}),
      ...(body.platform_type ? { platformType: body.platform_type } : {}),
      ...(body.messaging_limit_tier ? { messagingLimitTier: body.messaging_limit_tier } : {}),
    };
  } catch (error) {
    return {
      checked: true,
      errorCode: sanitizeMetaStatusError(error),
    };
  }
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

  if (error instanceof Error && error.name) return error.name;
  return 'META_STATUS_UNAVAILABLE';
}

function configured(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim();
  return normalized.length > 0 && !/^placeholder[-_]/iu.test(normalized);
}

function allConfigured(record: Record<string, boolean>): boolean {
  return Object.values(record).every(Boolean);
}

function statusFromRequired(record: Record<string, boolean>): ProviderRuntimeStatus {
  const values = Object.values(record);
  if (values.every(Boolean)) return 'configured';
  if (values.some(Boolean)) return 'partial';
  return 'not_configured';
}

function trimTrailingSlash(value: string): string {
  return value.endsWith('/') ? value.slice(0, -1) : value;
}
