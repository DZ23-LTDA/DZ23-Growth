import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';

import { AccessService } from '../../api/src/access-control/access.service.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../../api/src/audit-trail/index.js';
import { InMemoryFinanceLedgerRepository } from '../../api/src/finance/ledger/index.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, inMemoryFinanceLedgerDeps } from '../../api/src/finance/ledger/ledger.service.js';
import { defaultCategoryId } from '../../api/src/finance/setup/default-chart.js';
import { InMemoryFinanceSetupRepository } from '../../api/src/finance/setup/index.js';
import { inMemoryPaymentBatchesBackend, PaymentBatchesService } from '../../api/src/payments/batches/index.js';
import { PaymentProviderError } from '../../api/src/payments/payment-provider.port.js';
import { registerErrorHandlerPlugin } from '../../api/src/plugins/error-handler.js';
import { registerPaymentsBatchesRoutes } from '../../api/src/plugins/payments-batches.js';
import { buildBoleto } from '../../scripts/simuladores/parceiro-simulador.js';
import { InMemoryAccessRepository } from './in-memory-access.repository.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessScopes, EffectiveAccess, PresetProfileKey } from '../../api/src/access-control/access.types.js';
import type { AuditEvent } from '../../api/src/audit-trail/index.js';
import type { FinanceScope } from '../../api/src/finance/setup/index.js';
import type { BatchesContext, BatchPartnerResolver, InMemoryPaymentBatchesBackend } from '../../api/src/payments/batches/index.js';
import type { PartnerDdaBoleto, PartnerPaymentProvider, PartnerPaymentResult } from '../../api/src/payments/partner/index.js';
import type { ChargeKind, PaymentProviderErrorCode } from '../../api/src/payments/payment-provider.port.js';
import '../../api/src/plugins/auth.js';

/**
 * F3-E8: fixtures do pagamento em lote (sem banco e sem rede). Relógio fixo em 03/12/2026 (quinta) 12h de
 * Brasília; títulos a pagar no razão em memória; parceiro falso que guarda o pagamento por `paymentId`
 * (como o Asaas acha pelo externalReference) e deixa programar falhas por chamada.
 */
export const BATCH_NOW = new Date('2026-12-03T15:00:00.000Z');
export const BATCH_TENANT = 'tenant-e8';

export class FakePartner implements PartnerPaymentProvider {
  readonly id = 'simulador' as const;
  readonly supports: readonly ChargeKind[] = ['boleto_pix'];
  readonly calls: Array<{ kind: 'boleto' | 'pix'; paymentId: string; amountCents: number; target: string; scheduledFor: string }> = [];
  private readonly payments = new Map<string, PartnerPaymentResult>();
  private readonly failures = new Map<string, PaymentProviderError>();
  private queue: PaymentProviderError[] = [];
  /** Atraso artificial (corrida de dois envios ao mesmo tempo). */
  delayMs = 0;
  /** Resultado do próximo pagamento novo ('agendado' por padrão). */
  nextStatus: PartnerPaymentResult['status'] = 'agendado';

  failFor(paymentId: string, code: PaymentProviderErrorCode, message = 'O parceiro recusou o pagamento.') {
    this.failures.set(paymentId, new PaymentProviderError(code, code === 'PAYMENT_PROVIDER_REJECTED' ? 422 : 502, message));
  }

  failNext(code: PaymentProviderErrorCode, message = 'O parceiro não respondeu.') {
    this.queue.push(new PaymentProviderError(code, 504, message));
  }

  private async pay(kind: 'boleto' | 'pix', input: { paymentId: string; amountCents: number; scheduledFor: string }, target: string): Promise<PartnerPaymentResult> {
    this.calls.push({ kind, paymentId: input.paymentId, amountCents: input.amountCents, target, scheduledFor: input.scheduledFor });
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    const failure = this.failures.get(input.paymentId) ?? this.queue.shift();
    if (failure) {
      this.failures.delete(input.paymentId);
      throw failure;
    }
    // Idempotente pelo paymentId, como o Asaas pelo externalReference.
    const existing = this.payments.get(input.paymentId);
    if (existing) return { ...existing };
    const created = { providerPaymentId: `${kind === 'boleto' ? 'bill' : 'transfer'}:${input.paymentId.slice(0, 8)}`, status: this.nextStatus };
    this.payments.set(input.paymentId, created);
    return { ...created };
  }

  payBoleto(input: { paymentId: string; linhaDigitavel: string; amountCents: number; scheduledFor: string; description: string }) {
    return this.pay('boleto', input, input.linhaDigitavel);
  }

  payPix(input: { paymentId: string; pixKey: string; amountCents: number; scheduledFor: string; description: string }) {
    return this.pay('pix', input, input.pixKey);
  }

  /** Quantos pagamentos DIFERENTES o parceiro criou (dinheiro que sairia). */
  get distinctPayments(): number {
    return this.payments.size;
  }

  async cancelPayment(): Promise<void> {}
  async listDdaBoletos(): Promise<PartnerDdaBoleto[]> {
    return [];
  }
  async createCharge(): Promise<never> {
    throw new Error('não usado');
  }
  async getCharge(): Promise<never> {
    throw new Error('não usado');
  }
  async cancelCharge(): Promise<void> {}
  verifyWebhook(): never {
    throw new Error('não usado');
  }
  async healthCheck() {
    return { status: 'ok' as const, checkedAt: BATCH_NOW.toISOString(), latencyMs: 1, message: 'ok' };
  }
}

export function fakePartnerResolver(partner: FakePartner | null): BatchPartnerResolver {
  return {
    async resolve() {
      if (!partner) {
        const error = new PaymentProviderError('PAYMENT_PROVIDER_NOT_CONFIGURED', 503, 'Pronto, aguardando credencial: para pagar em lote, cadastre a chave da subconta da empresa no parceiro.');
        (error as PaymentProviderError & { expose: boolean }).expose = true;
        throw error;
      }
      return { key: 'parceiro_asaas', provider: partner };
    },
  };
}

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

export type BatchWorld = Awaited<ReturnType<typeof batchWorld>>;

/** Empresa com conta, dois centros e títulos a pagar no razão em memória; serviço de lotes pronto. */
export async function batchWorld(options: { partner?: FakePartner | null; now?: () => Date } = {}) {
  const now = options.now ?? (() => BATCH_NOW);
  const setup = new InMemoryFinanceSetupRepository({ now });
  const ledger = new InMemoryFinanceLedgerRepository({ setup, now });
  const parties = new InMemoryFinancePartyReader();
  const scope: FinanceScope = { tenantId: BATCH_TENANT, companyId: `empresa-${randomUUID().slice(0, 8)}` };
  await setup.provisionDefaults(scope);
  const account = await setup.saveBankAccount(null, scope, { name: 'Banco principal', kind: 'corrente', openingDate: '2026-01-01' }, 'dono');
  const otherAccount = await setup.saveBankAccount(null, scope, { name: 'Banco reserva', kind: 'corrente', openingDate: '2026-01-01' }, 'dono');
  const centerA = await setup.saveCostCenter(null, scope, { name: 'Administrativo' }, 'dono');
  const centerB = await setup.saveCostCenter(null, scope, { name: 'Obras' }, 'dono');
  const titles = new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger, setup, parties, now, audit: async () => undefined }));
  const backend: InMemoryPaymentBatchesBackend = inMemoryPaymentBatchesBackend({ ledger, setup, parties, now });
  const partner = options.partner === undefined ? new FakePartner() : options.partner;
  const audits: Array<{ action: string; actorId?: string; after?: unknown; tx: unknown }> = [];
  const service = new PaymentBatchesService({
    backend,
    partner: fakePartnerResolver(partner),
    systemAudit: async (event: AuditEvent, tx) => {
      audits.push({ action: event.action, ...(event.actorId ? { actorId: event.actorId } : {}), ...(event.after === undefined ? {} : { after: event.after }), tx });
    },
    now,
  });

  /** Título a pagar com UMA parcela; devolve o id da parcela. */
  async function payable(amountCents: number, dueDate = '2026-12-15', center: string = centerA.id): Promise<string> {
    const view = await titles.createDocument(undefined, { actorId: 'dono', access: 'system', via: 'api' }, scope, {
      direction: 'pagar', description: `Fornecedor ${amountCents}`, competenceDate: '2026-12-01', origin: 'manual', ownerId: 'dono',
      allocations: [{ categoryId: defaultCategoryId(scope, 'aluguel'), costCenterId: center, amountCents }],
      installments: [{ dueDate, amountCents }], idempotencyKey: `titulo-${randomUUID()}`,
    });
    return view.installments[0]!.id;
  }

  function context(actorId: string, access: EffectiveAccess = ownerAccess): BatchesContext {
    return {
      scope, actorId, access,
      audit: async (event) => {
        audits.push({ action: event.action, actorId, ...(event.after === undefined ? {} : { after: event.after }), tx: undefined });
      },
    };
  }

  const boleto = (amountCents: number, dueDate = '2026-12-15') => buildBoleto({ amountCents, dueDate, seed: `e8-${randomUUID()}` }).linha;

  return { scope, setup, ledger, titles, backend, parties, partner, service, audits, account: account.id, otherAccount: otherAccount.id,
    centerA: centerA.id, centerB: centerB.id, payable, context, boleto };
}

/* ------------------------------------------------------------------------------------------------
 * App das rotas (perfis reais do preset)
 * ---------------------------------------------------------------------------------------------- */

export type BatchActorKey = 'dono' | 'financeiro' | 'financeiro2' | 'financeiro3' | 'contador' | 'vendedor' | 'vazio' | 'contaReserva';
const actors: Record<BatchActorKey, { id: string; companyRole: string; tenantRole: string; preset: PresetProfileKey | 'vazio' | 'contaReserva' }> = {
  dono: { id: 'user-dono', companyRole: 'company_owner', tenantRole: 'tenant_owner', preset: 'dono' },
  financeiro: { id: 'user-fin', companyRole: 'operator', tenantRole: 'operator', preset: 'financeiro' },
  financeiro2: { id: 'user-fin-2', companyRole: 'operator', tenantRole: 'operator', preset: 'financeiro' },
  financeiro3: { id: 'user-fin-3', companyRole: 'operator', tenantRole: 'operator', preset: 'financeiro' },
  contador: { id: 'user-contador', companyRole: 'operator', tenantRole: 'operator', preset: 'contador' },
  vendedor: { id: 'user-vendedor', companyRole: 'operator', tenantRole: 'operator', preset: 'vendedor' },
  vazio: { id: 'user-vazio', companyRole: 'operator', tenantRole: 'operator', preset: 'vazio' },
  contaReserva: { id: 'user-reserva', companyRole: 'operator', tenantRole: 'operator', preset: 'contaReserva' },
};

export async function buildBatchesApp(options: { partner?: FakePartner | null; actorNames?: (ids: readonly string[]) => Promise<ReadonlyMap<string, string | null>> } = {}) {
  const world = await batchWorld(options.partner === undefined ? {} : { partner: options.partner });
  const scope = world.scope;
  const access = new InMemoryAccessRepository();
  const presets = access.seedPresets(scope);
  const empty = access.addProfile(scope, { name: 'Sem nada', grants: [] });
  const reserve = access.addProfile(scope, { name: 'Só a conta reserva', grants: [{ resource: 'payment_batches', actions: ['view', 'create', 'edit', 'delete', 'approve'], ownOnly: false }],
    scopes: { bankAccountIds: [world.otherAccount], costCenterIds: 'all' } });
  for (const actor of Object.values(actors)) {
    const profile = actor.preset === 'vazio' ? empty : actor.preset === 'contaReserva' ? reserve : presets[actor.preset];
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
    const actor = typeof name === 'string' ? actors[name as BatchActorKey] : undefined;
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
  await registerPaymentsBatchesRoutes(app, { service: world.service, audit: new AuditTrailService({ repository: auditStore, nodeEnv: 'test' }),
    ...(options.actorNames ? { actorNames: options.actorNames } : {}) });
  await app.ready();
  return { ...world, app, routes, auditStore };
}
