import Fastify from 'fastify';

import { AccessService } from '../../api/src/access-control/access.service.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../../api/src/audit-trail/index.js';
import { InMemoryChargesRepository } from '../../api/src/payments/charges/index.js';
import { PaymentProviderError } from '../../api/src/payments/payment-provider.port.js';
import { registerErrorHandlerPlugin } from '../../api/src/plugins/error-handler.js';
import { registerPaymentsChargesRoutes } from '../../api/src/plugins/payments-charges.js';
import { registerPublicChargesRoutes } from '../../api/src/plugins/public-charges.js';
import { PublicQuoteRateLimiter } from '../../api/src/sales/quote-share.service.js';
import { InMemoryAccessRepository } from './in-memory-access.repository.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessScopes, PresetProfileKey } from '../../api/src/access-control/access.types.js';
import type { AuditSink } from '../../api/src/audit-trail/index.js';
import type { ChargeInstallmentContext } from '../../api/src/payments/charges/index.js';
import type { ChargeKind, CreateChargeInput, PaymentProvider, ProviderCharge } from '../../api/src/payments/payment-provider.port.js';
import type { PaymentProviderRouter, ResolvedPaymentProvider } from '../../api/src/payments/payment-router.js';
import '../../api/src/plugins/auth.js';

/** F3-E1: fixtures das rotas de cobrança (sem banco, sem rede). */
export const CHARGES_TENANT = 'tenant-e1';
export const CHARGES_SCOPE = { tenantId: CHARGES_TENANT, companyId: 'company-a' };
export const CHARGES_NOW = new Date('2026-12-03T15:00:00.000Z');
export const CHARGES_SECRET = 's'.repeat(40);
export const CENTER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const CENTER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const PARCELA_DO_VENDEDOR = '22222222-2222-4222-8222-222222222222';
export const PARCELA_DO_COLEGA = '33333333-3333-4333-8333-333333333333';
export const PARCELA_CENTRO_B = '44444444-4444-4444-8444-444444444444';

export const chargePayer = {
  name: 'Maria Souza Lima', document: { kind: 'cpf' as const, value: '52998224725' }, email: 'maria@cliente.test', phone: '11999990000',
  address: { street: 'Rua A', number: '10', district: 'Centro', city: 'São Paulo', uf: 'SP', cep: '01001000' },
};

export function chargeInstallment(overrides: Partial<ChargeInstallmentContext> = {}): ChargeInstallmentContext {
  return {
    installmentId: PARCELA_DO_VENDEDOR, documentId: '11111111-1111-4111-8111-111111111111', number: 2, installmentsCount: 3, dueDate: '2026-12-10',
    amountCents: 40_000, paidCents: 0, discountCents: 0, discountUntil: null, status: 'aberta', ownerId: 'user-vendedor',
    expectedBankAccountId: null, direction: 'receber', documentStatus: 'ativo', description: 'Venda nº 123', documentNumber: '123', fineBp: 200,
    interestMonthlyBp: 100, costCenterIds: [CENTER_A], payer: chargePayer, ...overrides,
  };
}

export class FakePaymentProvider implements PaymentProvider {
  readonly id = 'simulador' as const;
  readonly supports: readonly ChargeKind[] = ['boleto_pix', 'pix', 'cartao_link'];
  readonly calls: CreateChargeInput[] = [];
  readonly cancelled: string[] = [];
  private readonly created = new Map<string, ProviderCharge>();
  private failures: PaymentProviderError[] = [];

  failNext(code: PaymentProviderError['code'], status = 503, message = 'O parceiro está fora do ar agora.') {
    this.failures.push(new PaymentProviderError(code, status, message));
  }

  async createCharge(input: CreateChargeInput): Promise<ProviderCharge> {
    this.calls.push(structuredClone(input));
    const failure = this.failures.shift();
    if (failure) throw failure;
    const charge = this.created.get(input.chargeId) ?? { providerChargeId: `pay_${input.chargeId.slice(0, 8)}`, status: 'ativa' as const,
      linhaDigitavel: '34191.79001 01043.510047 91020.150008 1 10010000040000', pixCopiaECola: '00020126BRCODE' };
    this.created.set(input.chargeId, charge);
    return { ...charge };
  }

  async getCharge(providerChargeId: string): Promise<ProviderCharge> {
    return [...this.created.values()].find((item) => item.providerChargeId === providerChargeId)!;
  }

  async cancelCharge(providerChargeId: string): Promise<void> {
    this.cancelled.push(providerChargeId);
  }

  verifyWebhook(): never {
    throw new Error('não usado');
  }

  async healthCheck() {
    return { status: 'ok' as const, checkedAt: CHARGES_NOW.toISOString(), latencyMs: 1, message: 'ok' };
  }
}

export function fakePaymentRouter(provider: PaymentProvider | null): PaymentProviderRouter {
  const resolve = async (): Promise<ResolvedPaymentProvider> => {
    if (!provider) {
      const error = new PaymentProviderError('PAYMENT_PROVIDER_NOT_CONFIGURED', 503, 'Pronto, aguardando credencial: para gerar boleto com Pix, cadastre a chave da subconta.');
      (error as PaymentProviderError & { expose: boolean }).expose = true;
      throw error;
    }
    return { key: 'parceiro_asaas', simulated: true, provider, release: async () => undefined };
  };
  return {
    resolve, resolveByKey: resolve,
    forKind: async () => (await resolve()).provider,
    byId: async () => (await resolve()).provider,
    pixAutomatico: async () => { throw new Error('não usado'); },
    partner: async () => { throw new Error('não usado'); },
  };
}

export type ChargesActorKey = 'dono' | 'financeiro' | 'contador' | 'vendedor' | 'colega' | 'vazio' | 'centroB';
const actors: Record<ChargesActorKey, { id: string; companyRole: string; tenantRole: string; preset: PresetProfileKey | 'vazio' | 'centroB' }> = {
  dono: { id: 'user-dono', companyRole: 'company_owner', tenantRole: 'tenant_owner', preset: 'dono' },
  financeiro: { id: 'user-fin', companyRole: 'operator', tenantRole: 'operator', preset: 'financeiro' },
  contador: { id: 'user-contador', companyRole: 'operator', tenantRole: 'operator', preset: 'contador' },
  vendedor: { id: 'user-vendedor', companyRole: 'operator', tenantRole: 'operator', preset: 'vendedor' },
  colega: { id: 'user-colega', companyRole: 'operator', tenantRole: 'operator', preset: 'vendedor' },
  vazio: { id: 'user-vazio', companyRole: 'operator', tenantRole: 'operator', preset: 'vazio' },
  centroB: { id: 'user-centro-b', companyRole: 'operator', tenantRole: 'operator', preset: 'centroB' },
};

export async function buildChargesApp(options: { provider?: FakePaymentProvider | null; audit?: AuditSink; limiter?: PublicQuoteRateLimiter } = {}) {
  const access = new InMemoryAccessRepository();
  const scope = CHARGES_SCOPE;
  const presets = access.seedPresets(scope);
  const empty = access.addProfile(scope, { name: 'Sem nada', grants: [] });
  const onlyB: AccessScopes = { bankAccountIds: 'all', costCenterIds: [CENTER_B] };
  const centerB = access.addProfile(scope, { name: 'Cobrança do centro B', grants: [{ resource: 'charges', actions: ['view', 'create', 'edit', 'delete'], ownOnly: false }], scopes: onlyB });
  for (const actor of Object.values(actors)) {
    const profile = actor.preset === 'vazio' ? empty : actor.preset === 'centroB' ? centerB : presets[actor.preset];
    access.addMember(scope, { userId: actor.id, companyRole: actor.companyRole, tenantRole: actor.tenantRole, accessProfileId: profile });
  }
  const repository = new InMemoryChargesRepository({ now: () => CHARGES_NOW });
  repository.seedCompany(scope, 'Empresa A Ltda');
  repository.seedInstallment(scope, chargeInstallment());
  repository.seedInstallment(scope, chargeInstallment({ installmentId: PARCELA_DO_COLEGA, ownerId: 'user-colega' }));
  repository.seedInstallment(scope, chargeInstallment({ installmentId: PARCELA_CENTRO_B, ownerId: 'user-fin', costCenterIds: [CENTER_B] }));
  const provider = options.provider === undefined ? new FakePaymentProvider() : options.provider;
  const auditStore = new InMemoryAuditTrailStore();

  const app: FastifyInstance = Fastify();
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('authContext', undefined);
  app.decorate('access', new AccessService(access));
  app.addHook('onRequest', async (request) => {
    const name = request.headers['x-test-actor'];
    const actor = typeof name === 'string' ? actors[name as ChargesActorKey] : undefined;
    if (!actor) return;
    request.authenticated = true;
    request.actor = { id: actor.id, role: actor.companyRole === 'company_owner' ? 'tenant_owner' : 'operator', tenantId: CHARGES_TENANT, companyId: scope.companyId, companyIds: [scope.companyId] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: actor.id, tenantId: CHARGES_TENANT, companyId: scope.companyId,
      tenantMembership: { tenantId: CHARGES_TENANT, actorId: actor.id, role: actor.tenantRole, status: 'active' },
      companyMembership: { tenantId: CHARGES_TENANT, companyId: scope.companyId, actorId: actor.id, role: actor.companyRole, status: 'active' },
      tenantRole: actor.tenantRole, companyRole: actor.companyRole, status: 'active', allowedCompanyIds: [scope.companyId], allowedBusinessUnitIds: [],
      roles: [actor.tenantRole, actor.companyRole],
    } as unknown as FastifyRequest['membershipContext'];
  });
  const routes: string[] = [];
  app.addHook('onRoute', (route) => {
    for (const method of [route.method].flat()) if (method !== 'HEAD') routes.push(`${method} ${route.url}`);
  });
  await registerErrorHandlerPlugin(app);
  const dependencies = {
    backend: { repository, publicScope: repository, transaction: <T>(_scope: unknown, work: (tx: unknown) => Promise<T>) => repository.atomically(() => work(undefined)) },
    router: fakePaymentRouter(provider),
    audit: options.audit ?? new AuditTrailService({ repository: auditStore, nodeEnv: 'test' }),
    tokenSecret: CHARGES_SECRET,
    publicBaseUrl: 'https://app.dz23.test',
    now: () => CHARGES_NOW,
  };
  await registerPaymentsChargesRoutes(app, dependencies);
  await registerPublicChargesRoutes(app, { ...dependencies, publicRateLimiter: options.limiter ?? new PublicQuoteRateLimiter({ limit: 30, now: () => CHARGES_NOW.getTime() }) });
  await app.ready();
  return { app, repository, provider, auditStore, routes };
}
