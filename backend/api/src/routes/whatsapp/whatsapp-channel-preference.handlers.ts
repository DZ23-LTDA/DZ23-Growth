import { z } from 'zod';

import { requireAccess } from '../../access-control/require-access.js';
import { auditHook, auditSinkOf } from '../../audit-trail/audit-writer.js';
import { createTenantContextFromRequest } from '../../composition/tenant/request-tenant-context.composition.js';
import { successResponse } from '../../core/responses.js';
import { requireAuthentication, requirePermission } from '../../security/index.js';
import { createTenantContext } from '../../tenant/index.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';

// F7-B1 (R-F7-01): a empresa escolhe entre o canal oficial, com a conexão DELA, e a Evolution que ela já tinha. O número de suporte
// da DZ23 não aparece aqui.
export type WhatsAppSelectableProvider = 'meta_whatsapp' | 'evolution';
type ChannelOption = { provider: WhatsAppSelectableProvider; connected: boolean; label: string; displayNumber?: string; reasonCode?: string };

const preferenceBody = z.object({ provider: z.enum(['meta_whatsapp', 'evolution']) }).strict();

export async function handleGetWhatsAppChannelPreference(request: FastifyRequest, app: FastifyInstance) {
  requireAuthentication(request);
  const scope = resolveScope(request);
  requirePermission(request, 'workspace:data:read', { ...scope, scope: 'company' });
  const tenantContext = createTenantContextFromRequest(request);
  const [settings, options] = await Promise.all([
    app.companySettings.get(tenantContext, scope),
    selectableOptions(app, scope),
  ]);
  const provider = settings.whatsappOutboundProvider;
  return successResponse({ provider: options.some((option) => option.provider === provider) ? provider : null, options }, request.id);
}

export async function handleSetWhatsAppChannelPreference(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request);
  const scope = resolveScope(request);
  requirePermission(request, 'workspace:data:write', { ...scope, scope: 'company' });
  // F1-FIX13: o canal de saída do WhatsApp é configuração da empresa (`settings.edit`).
  // Decisão (F1-FIX15 item 6, confirmada): muda para TODOS os envios da empresa, então não é ação
  // de atendimento (`inbox.*`); a mensagem de teste, que só usa o canal, fica em `inbox.create`.
  await requireAccess(request, { resource: 'settings', action: 'edit' });
  const { provider } = preferenceBody.parse(request.body);
  const options = await selectableOptions(app, scope);
  const selected = options.find((option) => option.provider === provider);
  if (!selected?.connected) {
    throw new WhatsAppChannelPreferenceError('WHATSAPP_CHANNEL_NOT_CONNECTED', 'The selected WhatsApp channel is not connected.', 409);
  }
  const tenantContext = createTenantContextFromRequest(request);
  // F1-D3: a troca do canal é uma configuração da empresa (company.settings.update, mesma transação).
  await app.companySettings.update(tenantContext, {
    ...scope,
    patch: { whatsappOutboundProvider: provider },
    actorId: actor.id,
  }, auditHook(request, auditSinkOf(app)));
  return successResponse({ provider, options }, request.id);
}

export async function resolvePreferredWhatsAppProvider(app: FastifyInstance, scope: { tenantId: string; companyId: string }): Promise<WhatsAppSelectableProvider | undefined> {
  const settings = await app.companySettings.get(createTenantContext({
    identity: { tenantId: scope.tenantId, companyId: scope.companyId, actorId: 'whatsapp-runtime' },
    scope: 'company',
    source: 'internal_service',
    policy: { requireCompany: true, allowInternalService: true, allowedCompanyIds: [scope.companyId] },
  }), scope).catch(() => undefined);
  const provider = settings?.whatsappOutboundProvider;
  return provider === 'evolution' || provider === 'meta_whatsapp' ? provider : undefined;
}

async function selectableOptions(app: FastifyInstance, scope: { tenantId: string; companyId: string }): Promise<ChannelOption[]> {
  const [meta, evolution, allowed] = await Promise.all([
    app.whatsappChannels.isMetaConnected(scope).catch(() => false),
    app.evolutionTenantInstances.observeState(scope).catch(() => undefined),
    app.whatsappChannels.assertEvolutionAllowed(scope).then(() => true, () => false),
  ]);
  const evolutionConnected = evolution?.connected === true && allowed;
  return [
    { provider: 'meta_whatsapp', connected: meta, label: 'WhatsApp oficial (Meta)', ...(meta ? {} : { reasonCode: 'META_WHATSAPP_NOT_CONNECTED' }) },
    { provider: 'evolution', connected: evolutionConnected, label: 'Evolution API', ...(evolutionConnected ? {} : { reasonCode: evolution?.connected === true ? 'WHATSAPP_EVOLUTION_NOT_ALLOWED' : 'EVOLUTION_NOT_CONNECTED' }) },
  ];
}

function resolveScope(request: FastifyRequest): { tenantId: string; companyId: string } {
  const membership = request.membershipContext;
  const companyId = membership?.companyId ?? (membership?.allowedCompanyIds.length === 1 ? membership.allowedCompanyIds[0] : undefined);
  if (!membership || !companyId || !membership.allowedCompanyIds.includes(companyId)) {
    throw new WhatsAppChannelPreferenceError('WHATSAPP_COMPANY_REQUIRED', 'Company context is required.', 403);
  }
  return { tenantId: membership.tenantId, companyId };
}

export class WhatsAppChannelPreferenceError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode: number) { super(message); this.name = 'WhatsAppChannelPreferenceError'; }
}
