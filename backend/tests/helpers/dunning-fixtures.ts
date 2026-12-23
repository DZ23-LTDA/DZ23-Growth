import { InMemoryMessageChannel, StaticChannelResolver } from '../../api/src/dunning/channels/simulated.channels.js';
import { InMemoryDunningRepository } from '../../api/src/dunning/dunning.repository.js';
import { DunningService } from '../../api/src/dunning/dunning.service.js';

import type { AuditEvent } from '../../api/src/audit-trail/index.js';
import type { DunningChannel, DunningSkipReason } from '../../api/src/dunning/channels/channel.port.js';
import type { DunningWhatsappQueue } from '../../api/src/dunning/whatsapp-queue.js';
import type { FinanceScope } from '../../api/src/finance/setup/setup.repository.js';

/** F3-E7: fixtures da régua (sem banco, sem rede). */
export const DUNNING_SCOPE: FinanceScope = { tenantId: 'tenant-e7', companyId: 'company-a' };
export const DUNNING_OTHER_SCOPE: FinanceScope = { tenantId: 'tenant-e7', companyId: 'company-b' };
export const DUNNING_SECRET = 'segredo-de-teste-da-e7-com-mais-de-32-bytes';
export const DUNNING_PUBLIC_URL = 'https://app.dz23.test';

/** Segunda-feira, 07/12/2026, 08h00 em Brasília (11h00 UTC). */
export const MON_08 = new Date('2026-12-07T11:00:00.000Z');
/** Segunda-feira, 21h00 em Brasília (terça 00h00 UTC). */
export const MON_21 = new Date('2026-12-08T00:00:00.000Z');
/** Terça-feira, 08h00 em Brasília. */
export const TUE_08 = new Date('2026-12-08T11:00:00.000Z');
/** Domingo, 06/12/2026, 10h00 em Brasília. */
export const SUN_10 = new Date('2026-12-06T13:00:00.000Z');

export const PARTY_MARIA = 'aaaaaaaa-0000-4000-8000-000000000001';
export const PARTY_JOAO = 'aaaaaaaa-0000-4000-8000-000000000002';
export const PARCELA_1 = 'bbbbbbbb-0000-4000-8000-000000000001';
export const PARCELA_2 = 'bbbbbbbb-0000-4000-8000-000000000002';
export const PARCELA_3 = 'bbbbbbbb-0000-4000-8000-000000000003';
export const COBRANCA_1 = 'cccccccc-0000-4000-8000-000000000001';

export type ChannelSetup = Partial<Record<DunningChannel, InMemoryMessageChannel | DunningSkipReason>>;

export function buildDunningService(options: { channels?: ChannelSetup; now?: () => Date; whatsappTemplate?: string | null;
  whatsappPolicy?: ConstructorParameters<typeof DunningService<unknown>>[0]['whatsappPolicy'];
  whatsappQueue?: DunningWhatsappQueue<unknown>;
  logger?: { warn(payload: Record<string, unknown>, message: string): void } } = {}) {
  const repository = new InMemoryDunningRepository({ now: options.now ?? (() => MON_08) });
  repository.seedCompany(DUNNING_SCOPE, 'Padaria Boa Massa');
  repository.seedCompany(DUNNING_OTHER_SCOPE, 'Outra Empresa');
  repository.seedParty(DUNNING_SCOPE, { id: PARTY_MARIA, name: 'Maria Souza Lima', email: 'maria@cliente.test', phone: '(11) 98765-4321', ownerId: 'user-vendedor' });
  repository.seedParty(DUNNING_SCOPE, { id: PARTY_JOAO, name: 'João Pereira', email: null, phone: null, ownerId: 'user-colega' });
  const email = new InMemoryMessageChannel('email');
  const sms = new InMemoryMessageChannel('sms');
  const whatsapp = new InMemoryMessageChannel('whatsapp');
  const setup: ChannelSetup = { email, sms, whatsapp, ...(options.channels ?? {}) };
  const resolver = new StaticChannelResolver(setup);
  const audits: Array<{ scope: FinanceScope; event: Omit<AuditEvent, 'scope'> }> = [];
  const service = new DunningService<unknown>({
    backend: { repository, transaction: (_scope, work) => repository.atomically(() => work(undefined)) },
    channels: resolver,
    tokenSecret: DUNNING_SECRET,
    publicBaseUrl: DUNNING_PUBLIC_URL,
    systemAudit: async (scope, event) => { audits.push({ scope, event }); },
    // F7-A3: a política tem teste próprio; aqui, liberada, salvo no caso que a testa.
    whatsappPolicy: options.whatsappPolicy ?? (async () => null),
    now: options.now ?? (() => MON_08),
    ...(options.whatsappQueue ? { whatsappQueue: options.whatsappQueue } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
  });
  if (options.whatsappTemplate !== undefined) repository.setWhatsappTemplate(DUNNING_SCOPE, options.whatsappTemplate);
  return { service, repository, channels: { email, sms, whatsapp }, resolver, audits };
}

/* ------------------------------------------------------------------------------------------------
 * App de teste das rotas (sem banco, sem rede), no molde de pix-mandates-fixtures.
 * ---------------------------------------------------------------------------------------------- */

export const PARTY_FORNECEDOR = 'aaaaaaaa-0000-4000-8000-000000000003';
export const CENTER_A = 'dddddddd-0000-4000-8000-00000000000a';
export const CENTER_B = 'dddddddd-0000-4000-8000-00000000000b';

export type DunningActorKey = 'dono' | 'financeiro' | 'vendedor' | 'colega' | 'vazio' | 'centroB';
const dunningActors: Record<DunningActorKey, { id: string; companyRole: string; tenantRole: string; profile: DunningActorKey }> = {
  dono: { id: 'user-dono', companyRole: 'company_owner', tenantRole: 'tenant_owner', profile: 'dono' },
  financeiro: { id: 'user-fin', companyRole: 'operator', tenantRole: 'operator', profile: 'financeiro' },
  vendedor: { id: 'user-vendedor', companyRole: 'operator', tenantRole: 'operator', profile: 'vendedor' },
  colega: { id: 'user-colega', companyRole: 'operator', tenantRole: 'operator', profile: 'vendedor' },
  vazio: { id: 'user-vazio', companyRole: 'operator', tenantRole: 'operator', profile: 'vazio' },
  centroB: { id: 'user-centro-b', companyRole: 'operator', tenantRole: 'operator', profile: 'centroB' },
};

/** `sessionScope` (F7-B1): a empresa da sessão, quando o teste usa um banco de verdade. */
export async function buildDunningApp(sessionScope?: { tenantId: string; companyId: string }) {
  const { default: Fastify } = await import('fastify');
  const { AccessService } = await import('../../api/src/access-control/access.service.js');
  const { AuditTrailService, InMemoryAuditTrailStore } = await import('../../api/src/audit-trail/index.js');
  const { registerErrorHandlerPlugin } = await import('../../api/src/plugins/error-handler.js');
  const { registerDunningRoutes, dunningServiceFor } = await import('../../api/src/plugins/dunning.js');
  const { InMemoryAccessRepository } = await import('./in-memory-access.repository.js');
  await import('../../api/src/plugins/auth.js');

  const built = buildDunningService();
  const { repository } = built;
  repository.seedParty(DUNNING_SCOPE, { id: PARTY_FORNECEDOR, name: 'Fornecedor Ltda', email: 'f@f.test', phone: null, ownerId: 'user-vendedor', roles: ['supplier'] });
  repository.seedInstallment(DUNNING_SCOPE, { id: PARCELA_1, partyId: PARTY_MARIA, dueDate: '2026-12-10', amountCents: 12_345, ownerId: 'user-vendedor', costCenterIds: [CENTER_A] });
  repository.seedInstallment(DUNNING_SCOPE, { id: PARCELA_2, partyId: PARTY_JOAO, dueDate: '2026-12-10', amountCents: 5_000, ownerId: 'user-colega', costCenterIds: [CENTER_A] });
  repository.seedInstallment(DUNNING_SCOPE, { id: PARCELA_3, partyId: PARTY_MARIA, dueDate: '2026-12-01', amountCents: 5_000, paidCents: 5_000, status: 'paga', ownerId: 'user-vendedor', costCenterIds: [CENTER_A] });
  repository.updateParty(DUNNING_SCOPE, PARTY_JOAO, { email: 'joao@cliente.test' });

  const access = new InMemoryAccessRepository();
  const scope = sessionScope ?? { tenantId: DUNNING_SCOPE.tenantId, companyId: DUNNING_SCOPE.companyId };
  const presets = access.seedPresets(scope);
  const profiles: Record<DunningActorKey, string> = {
    dono: presets.dono,
    financeiro: presets.financeiro,
    vendedor: access.addProfile(scope, { name: 'Vendedor da régua', grants: [
      { resource: 'charges', actions: ['view', 'edit'], ownOnly: true },
      { resource: 'customers', actions: ['view', 'edit'], ownOnly: true },
    ] }),
    colega: presets.vendedor,
    vazio: access.addProfile(scope, { name: 'Sem nada', grants: [] }),
    centroB: access.addProfile(scope, { name: 'Centro B', grants: [
      { resource: 'charges', actions: ['view', 'edit'], ownOnly: false },
      { resource: 'customers', actions: ['view', 'edit'], ownOnly: false },
    ], scopes: { bankAccountIds: 'all', costCenterIds: [CENTER_B] } }),
  };
  for (const actor of Object.values(dunningActors)) {
    access.addMember(scope, { userId: actor.id, companyRole: actor.companyRole, tenantRole: actor.tenantRole, accessProfileId: profiles[actor.profile] });
  }
  const auditStore = new InMemoryAuditTrailStore();
  const app = Fastify();
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('authContext', undefined);
  app.decorate('access', new AccessService(access));
  app.addHook('onRequest', async (request) => {
    const name = request.headers['x-test-actor'];
    const actor = typeof name === 'string' ? dunningActors[name as DunningActorKey] : undefined;
    if (!actor) return;
    request.authenticated = true;
    request.actor = { id: actor.id, role: actor.companyRole === 'company_owner' ? 'tenant_owner' : 'operator', tenantId: scope.tenantId, companyId: scope.companyId,
      companyIds: [scope.companyId] } as typeof request.actor;
    request.membershipContext = {
      actorId: actor.id, tenantId: scope.tenantId, companyId: scope.companyId,
      tenantMembership: { tenantId: scope.tenantId, actorId: actor.id, role: actor.tenantRole, status: 'active' },
      companyMembership: { tenantId: scope.tenantId, companyId: scope.companyId, actorId: actor.id, role: actor.companyRole, status: 'active' },
      tenantRole: actor.tenantRole, companyRole: actor.companyRole, status: 'active', allowedCompanyIds: [scope.companyId], allowedBusinessUnitIds: [],
      roles: [actor.tenantRole, actor.companyRole],
    } as unknown as typeof request.membershipContext;
  });
  const routes: string[] = [];
  app.addHook('onRoute', (route) => {
    for (const method of [route.method].flat()) if (method !== 'HEAD') routes.push(`${method} ${route.url}`);
  });
  await registerErrorHandlerPlugin(app);
  await registerDunningRoutes(app, {
    backend: { repository, transaction: (_scope, work) => repository.atomically(() => work(undefined)) },
    channels: built.resolver,
    audit: new AuditTrailService({ repository: auditStore, nodeEnv: 'test' }),
    tokenSecret: DUNNING_SECRET,
    publicBaseUrl: DUNNING_PUBLIC_URL,
    now: () => MON_08,
  });
  await app.ready();
  return { app, repository, channels: built.channels, auditStore, routes, service: dunningServiceFor(app) };
}
