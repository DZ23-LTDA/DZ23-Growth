import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';

import { AccessService } from '../../api/src/access-control/access.service.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../../api/src/audit-trail/index.js';
import { inMemoryDdaBackend, DdaService } from '../../api/src/banking/dda/index.js';
import { InMemoryFinanceLedgerRepository } from '../../api/src/finance/ledger/index.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, inMemoryFinanceLedgerDeps } from '../../api/src/finance/ledger/ledger.service.js';
import { defaultCategoryId } from '../../api/src/finance/setup/default-chart.js';
import { InMemoryFinanceSetupRepository } from '../../api/src/finance/setup/index.js';
import { createPartnerPaymentProvider } from '../../api/src/payments/partner/index.js';
import { registerErrorHandlerPlugin } from '../../api/src/plugins/error-handler.js';
import { registerBankingDdaRoutes } from '../../api/src/plugins/banking-dda.js';
import { InMemoryAccessRepository } from './in-memory-access.repository.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessScopes, EffectiveAccess, PresetProfileKey } from '../../api/src/access-control/access.types.js';
import type { DdaContext, DdaPartnerResolver, InMemoryDdaBackend } from '../../api/src/banking/dda/index.js';
import type { FinanceScope } from '../../api/src/finance/setup/index.js';
import type { PartnerEnv } from '../../api/src/payments/partner/index.js';
import type { PartnerSimulator } from '../../scripts/simuladores/parceiro-simulador.js';
import '../../api/src/plugins/auth.js';

/**
 * F3-D6: fixtures do DDA (sem banco). Relógio fixo em 03/12/2026 (quinta) 12h de Brasília; títulos a pagar no
 * razão em memória; o parceiro é o SIMULADOR local (HTTP em loopback, `parceiro-simulador.ts`) pelo mesmo
 * adaptador da produção (`createPartnerPaymentProvider` no modo simulador) — nenhuma chamada real.
 */
export const DDA_NOW = new Date('2026-12-03T15:00:00.000Z');
export const DDA_TENANT = 'tenant-d6';
export const COMPANY_CNPJ = '11222333000181';

export const ownerAccess: EffectiveAccess = {
  profileId: 'perfil-dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
};

export function scopedAccess(scopes: AccessScopes): EffectiveAccess {
  return {
    profileId: 'perfil-financeiro', profileName: 'Financeiro', isOwner: false,
    grants: [{ resource: 'payment_batches', actions: ['view', 'create', 'edit', 'delete', 'approve'], ownOnly: false },
      { resource: 'finance_payables', actions: ['view', 'create', 'edit'], ownOnly: false }],
    scopes,
  };
}

/** Parceiro do DDA: o simulador (modo `simulador`) ou nenhum (`null` → 503 "aguardando credencial"). */
export function simulatorResolver(simulator: PartnerSimulator | null): DdaPartnerResolver {
  return {
    async resolve() {
      if (!simulator) return null;
      const env: PartnerEnv = { PAYMENT_BOLETO_PROVIDER: 'none', PAYMENT_BATCH_PROVIDER: 'simulador', PARTNER_SIMULATOR_URL: simulator.url };
      const provider = createPartnerPaymentProvider(env, undefined, 'batch');
      return provider ? { key: 'parceiro_asaas', source: provider } : null;
    },
  };
}

export type DdaWorld = Awaited<ReturnType<typeof ddaWorld>>;

export async function ddaWorld(options: { simulator: PartnerSimulator | null; now?: () => Date }) {
  const now = options.now ?? (() => DDA_NOW);
  const setup = new InMemoryFinanceSetupRepository({ now });
  const ledger = new InMemoryFinanceLedgerRepository({ setup, now });
  const parties = new InMemoryFinancePartyReader();
  const scope: FinanceScope = { tenantId: DDA_TENANT, companyId: `empresa-${randomUUID().slice(0, 8)}` };
  await setup.provisionDefaults(scope);
  const account = await setup.saveBankAccount(null, scope, { name: 'Banco principal', kind: 'corrente', openingDate: '2026-01-01' }, 'dono');
  const centerA = await setup.saveCostCenter(null, scope, { name: 'Administrativo' }, 'dono');
  const centerB = await setup.saveCostCenter(null, scope, { name: 'Obras' }, 'dono');
  const titles = new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger, setup, parties, now, audit: async () => undefined }));
  const backend: InMemoryDdaBackend = inMemoryDdaBackend({ ledger, setup, parties, now });
  const audits: Array<{ action: string; actorId: string }> = [];
  const service = new DdaService({ backend, partner: simulatorResolver(options.simulator), now });
  const category = defaultCategoryId(scope, 'aluguel');

  function context(actorId = 'user-fin', access: EffectiveAccess | 'system' = ownerAccess): DdaContext {
    return {
      scope, actorId, access,
      audit: async (event) => {
        audits.push({ action: event.action, actorId });
      },
    };
  }

  /** Título a pagar já lançado (uma parcela) para a pessoa; devolve o id da parcela. */
  async function payable(input: { partyId: string; amountCents: number; dueDate: string; center?: string }): Promise<string> {
    const view = await titles.createDocument(undefined, { actorId: 'dono', access: 'system', via: 'api' }, scope, {
      direction: 'pagar', partyId: input.partyId, description: `Conta ${input.amountCents}`, competenceDate: '2026-12-01', origin: 'manual', ownerId: 'dono',
      allocations: [{ categoryId: category, costCenterId: input.center ?? centerA.id, amountCents: input.amountCents }],
      installments: [{ dueDate: input.dueDate, amountCents: input.amountCents }], idempotencyKey: `titulo-${randomUUID()}`,
    });
    return view.installments[0]!.id;
  }

  async function payablesCount(): Promise<number> {
    return (await ledger.listTitles(undefined, scope, { direction: 'pagar', pageSize: 200 }, { costCenterIds: 'all', bankAccountIds: 'all' })).total;
  }

  return { scope, setup, ledger, titles, parties, backend, service, audits, account: account.id, centerA: centerA.id, centerB: centerB.id, category,
    context, payable, payablesCount };
}

/* ------------------------------------------------------------------------------------------------
 * App das rotas (perfis reais do preset)
 * ---------------------------------------------------------------------------------------------- */

export type DdaActorKey = 'dono' | 'financeiro' | 'contador' | 'vendedor' | 'vazio';
const actors: Record<DdaActorKey, { id: string; companyRole: string; tenantRole: string; preset: PresetProfileKey | 'vazio' }> = {
  dono: { id: 'user-dono', companyRole: 'company_owner', tenantRole: 'tenant_owner', preset: 'dono' },
  financeiro: { id: 'user-fin', companyRole: 'operator', tenantRole: 'operator', preset: 'financeiro' },
  contador: { id: 'user-contador', companyRole: 'operator', tenantRole: 'operator', preset: 'contador' },
  vendedor: { id: 'user-vendedor', companyRole: 'operator', tenantRole: 'operator', preset: 'vendedor' },
  vazio: { id: 'user-vazio', companyRole: 'operator', tenantRole: 'operator', preset: 'vazio' },
};

export async function buildDdaApp(options: { simulator: PartnerSimulator | null }) {
  const world = await ddaWorld({ simulator: options.simulator });
  const scope = world.scope;
  const access = new InMemoryAccessRepository();
  const presets = access.seedPresets(scope);
  const empty = access.addProfile(scope, { name: 'Sem nada', grants: [] });
  for (const actor of Object.values(actors)) {
    const profile = actor.preset === 'vazio' ? empty : presets[actor.preset];
    access.addMember(scope, { userId: actor.id, companyRole: actor.companyRole, tenantRole: actor.tenantRole, accessProfileId: profile });
  }
  const auditStore = new InMemoryAuditTrailStore();
  const app: FastifyInstance = Fastify();
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('authContext', undefined);
  app.decorate('access', new AccessService(access));
  app.addHook('onRequest', async (request) => {
    const name = request.headers['x-test-actor'];
    const actor = typeof name === 'string' ? actors[name as DdaActorKey] : undefined;
    if (!actor) return;
    request.authenticated = true;
    request.actor = { id: actor.id, role: actor.companyRole === 'company_owner' ? 'tenant_owner' : 'operator', tenantId: scope.tenantId, companyId: scope.companyId,
      companyIds: [scope.companyId] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: actor.id, tenantId: scope.tenantId, companyId: scope.companyId,
      tenantMembership: { tenantId: scope.tenantId, actorId: actor.id, role: actor.tenantRole, status: 'active' },
      companyMembership: { tenantId: scope.tenantId, companyId: scope.companyId, actorId: actor.id, role: actor.companyRole, status: 'active' },
      tenantRole: actor.tenantRole, companyRole: actor.companyRole, status: 'active', allowedCompanyIds: [scope.companyId], allowedBusinessUnitIds: [],
      roles: [actor.tenantRole, actor.companyRole],
    } as unknown as FastifyRequest['membershipContext'];
  });
  const routes: string[] = [];
  app.addHook('onRoute', (route) => {
    for (const method of [route.method].flat()) if (method !== 'HEAD') routes.push(`${method} ${route.url}`);
  });
  await registerErrorHandlerPlugin(app);
  await registerBankingDdaRoutes(app, { service: world.service, audit: new AuditTrailService({ repository: auditStore, nodeEnv: 'test' }) });
  await app.ready();
  return { ...world, app, routes, auditStore };
}
