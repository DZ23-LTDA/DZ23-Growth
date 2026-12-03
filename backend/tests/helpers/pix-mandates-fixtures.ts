import Fastify from 'fastify';

import { AccessService } from '../../api/src/access-control/access.service.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../../api/src/audit-trail/index.js';
import { InMemoryChargesRepository } from '../../api/src/payments/charges/index.js';
import { InMemoryPixMandatesRepository, PixMandatesService } from '../../api/src/payments/mandates/index.js';
import { PaymentProviderError } from '../../api/src/payments/payment-provider.port.js';
import { registerErrorHandlerPlugin } from '../../api/src/plugins/error-handler.js';
import { registerPaymentsMandatesRoutes } from '../../api/src/plugins/payments-mandates.js';
import { chargeInstallment, chargePayer } from './charges-fixtures.js';
import { InMemoryAccessRepository } from './in-memory-access.repository.js';

import type { AuditEvent } from '../../api/src/audit-trail/index.js';
import type { FinanceScope } from '../../api/src/finance/setup/setup.repository.js';
import type { MandateContext, MandateContractContext } from '../../api/src/payments/mandates/index.js';
import type { PaymentProvider, PixAutomaticoProvider, ProviderCharge } from '../../api/src/payments/payment-provider.port.js';
import type { PaymentProviderRouter } from '../../api/src/payments/payment-router.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import '../../api/src/plugins/auth.js';

/** F3-E6: fixtures do Pix Automático (sem banco, sem rede). */
export const MANDATE_SCOPE: FinanceScope = { tenantId: 'tenant-e6', companyId: 'company-a' };
export const MANDATE_OTHER_SCOPE: FinanceScope = { tenantId: 'tenant-e6', companyId: 'company-b' };
/** 12h em São Paulo: hoje = 2026-12-03. */
export const MANDATE_NOW = new Date('2026-12-03T15:00:00.000Z');
export const MANDATE_SECRET = 's'.repeat(40);
export const CONTRATO_DO_VENDEDOR = '55555555-5555-4555-8555-555555555555';
export const CONTRATO_DO_COLEGA = '66666666-6666-4666-8666-666666666666';
export const CONTRATO_BIMESTRAL = '77777777-7777-4777-8777-777777777777';
export const CONTRATO_SEM_CPF = '88888888-8888-4888-8888-888888888888';
export const CONTRATO_RASCUNHO = '99999999-9999-4999-8999-999999999999';

export function mandateContract(overrides: Partial<MandateContractContext> = {}): MandateContractContext {
  return {
    contractId: CONTRATO_DO_VENDEDOR, number: 42, status: 'ativo', ownerId: 'user-vendedor', partyId: 'aaaaaaaa-0000-4000-8000-000000000001',
    billingFrequency: 'mensal', startDate: '2026-11-01', endDate: null, costCenterId: null, bankAccountId: null, payer: chargePayer, ...overrides,
  };
}

/** PSP falso do Pix Automático: registra as chamadas, falha sob comando. */
export class FakePixAutomatico implements PixAutomaticoProvider {
  readonly created: Array<Parameters<PixAutomaticoProvider['createMandate']>[0]> = [];
  readonly cancelled: string[] = [];
  readonly scheduled: Array<Parameters<PixAutomaticoProvider['scheduleMandateCharge']>[0]> = [];
  private readonly charges = new Map<string, ProviderCharge>();
  private createFailures: PaymentProviderError[] = [];
  private scheduleFailures: PaymentProviderError[] = [];
  private sequence = 0;

  failNextCreate(code: PaymentProviderError['code'], status = 503, message = 'O PSP do Pix está fora do ar agora.') {
    this.createFailures.push(new PaymentProviderError(code, status, message));
  }

  failNextSchedule(code: PaymentProviderError['code'], status = 503, message = 'O PSP do Pix está fora do ar agora.') {
    this.scheduleFailures.push(new PaymentProviderError(code, status, message));
  }

  async createMandate(input: Parameters<PixAutomaticoProvider['createMandate']>[0]) {
    this.created.push(structuredClone(input));
    const failure = this.createFailures.shift();
    if (failure) throw failure;
    this.sequence += 1;
    return { providerMandateId: `RR1234567820261203sim${String(this.sequence).padStart(4, '0')}`, authorizationPayload: `00020101021280BRCODE${this.sequence}6304ABCD` };
  }

  async cancelMandate(providerMandateId: string): Promise<void> {
    this.cancelled.push(providerMandateId);
  }

  async scheduleMandateCharge(input: Parameters<PixAutomaticoProvider['scheduleMandateCharge']>[0]): Promise<ProviderCharge> {
    this.scheduled.push(structuredClone(input));
    const failure = this.scheduleFailures.shift();
    if (failure) throw failure;
    const txid = input.chargeId.replace(/-/gu, '');
    const charge: ProviderCharge = this.charges.get(txid) ?? { providerChargeId: txid, txid, status: 'ativa' };
    this.charges.set(txid, charge);
    return { ...charge };
  }

  async getCharge(providerChargeId: string): Promise<ProviderCharge> {
    const found = this.charges.get(providerChargeId);
    if (!found) throw new PaymentProviderError('PAYMENT_PROVIDER_REJECTED', 404, 'Cobrança não encontrada no PSP.');
    return { ...found };
  }
}

export function fakeMandateRouter(automatico: FakePixAutomatico | null): Pick<PaymentProviderRouter, 'pixAutomatico' | 'byId'> {
  const notConfigured = () => {
    const error = new PaymentProviderError('PAYMENT_PROVIDER_NOT_CONFIGURED', 503, 'Pronto, aguardando credencial: para o Pix Automático, cadastre o PSP Pix da empresa em Integrações.');
    (error as PaymentProviderError & { expose: boolean }).expose = true;
    return error;
  };
  return {
    pixAutomatico: async () => {
      if (!automatico) throw notConfigured();
      return automatico;
    },
    byId: async () => {
      if (!automatico) throw notConfigured();
      return { getCharge: (id: string) => automatico.getCharge(id) } as unknown as PaymentProvider;
    },
  };
}

export function mandateContext(actorId = 'user-fin', authorize: MandateContext['authorize'] = () => undefined) {
  const audits: Array<Omit<AuditEvent, 'scope'>> = [];
  const context: MandateContext = { actorId, authorize, audit: async (event) => { audits.push(event); } };
  return { context, audits };
}

export function buildMandatesService(options: { automatico?: FakePixAutomatico | null; now?: () => Date } = {}) {
  const repository = new InMemoryPixMandatesRepository({ now: options.now ?? (() => MANDATE_NOW) });
  for (const scope of [MANDATE_SCOPE, MANDATE_OTHER_SCOPE]) repository.seedContract(scope, mandateContract());
  repository.seedContract(MANDATE_SCOPE, mandateContract({ contractId: CONTRATO_DO_COLEGA, ownerId: 'user-colega' }));
  repository.seedContract(MANDATE_SCOPE, mandateContract({ contractId: CONTRATO_BIMESTRAL, billingFrequency: 'bimestral' }));
  repository.seedContract(MANDATE_SCOPE, mandateContract({ contractId: CONTRATO_SEM_CPF, payer: { ...chargePayer, document: null } }));
  repository.seedContract(MANDATE_SCOPE, mandateContract({ contractId: CONTRATO_RASCUNHO, status: 'rascunho' }));
  const automatico = options.automatico === undefined ? new FakePixAutomatico() : options.automatico;
  const systemAudits: Array<{ scope: FinanceScope; event: Omit<AuditEvent, 'scope'> }> = [];
  const service = new PixMandatesService<unknown>({
    backend: { repository, owners: repository, transaction: (_scope, work) => repository.atomically(() => work(undefined)) },
    router: fakeMandateRouter(automatico),
    simulated: true,
    systemAudit: async (scope, event) => { systemAudits.push({ scope, event }); },
    now: options.now ?? (() => MANDATE_NOW),
  });
  return { service, repository, automatico, systemAudits };
}

/** Repositórios em memória das cobranças e dos mandatos com uma transação única para a rotina. */
export function buildSchedulerStores(now: () => Date = () => MANDATE_NOW) {
  const mandates = new InMemoryPixMandatesRepository({ now });
  const charges = new InMemoryChargesRepository({ now });
  charges.seedCompany(MANDATE_SCOPE, 'Empresa A Ltda');
  mandates.seedContract(MANDATE_SCOPE, mandateContract());
  const transaction = <T>(_scope: FinanceScope, work: (tx: unknown) => Promise<T>) => mandates.atomically(() => charges.atomically(() => work(undefined)));
  /** Parcela do contrato vencendo em `dueDate`, semeada nos dois repositórios. */
  const seedInstallment = (installmentId: string, dueDate: string, amountCents = 30_000) => {
    mandates.seedContractInstallment(MANDATE_SCOPE, CONTRATO_DO_VENDEDOR, { installmentId, dueDate, amountCents, paidCents: 0, status: 'aberta' });
    charges.seedInstallment(MANDATE_SCOPE, chargeInstallment({ installmentId, dueDate, amountCents, number: 1, installmentsCount: 1, description: 'Contrato nº 42' }));
  };
  return { mandates, charges, transaction, seedInstallment };
}

/* ------------------------------------------------------------------------------------------------
 * App de teste das rotas (sem banco, sem rede), no molde de charges-fixtures.
 * ---------------------------------------------------------------------------------------------- */

export type MandatesActorKey = 'dono' | 'financeiro' | 'vendedor' | 'colega' | 'vazio' | 'centroB';
const mandateActors: Record<MandatesActorKey, { id: string; companyRole: string; tenantRole: string; profile: 'dono' | 'financeiro' | 'contratos' | 'vazio' | 'centroB' }> = {
  dono: { id: 'user-dono', companyRole: 'company_owner', tenantRole: 'tenant_owner', profile: 'dono' },
  financeiro: { id: 'user-fin', companyRole: 'operator', tenantRole: 'operator', profile: 'financeiro' },
  vendedor: { id: 'user-vendedor', companyRole: 'operator', tenantRole: 'operator', profile: 'contratos' },
  colega: { id: 'user-colega', companyRole: 'operator', tenantRole: 'operator', profile: 'contratos' },
  vazio: { id: 'user-vazio', companyRole: 'operator', tenantRole: 'operator', profile: 'vazio' },
  centroB: { id: 'user-centro-b', companyRole: 'operator', tenantRole: 'operator', profile: 'centroB' },
};

export async function buildMandatesApp(options: { automatico?: FakePixAutomatico | null } = {}) {
  const access = new InMemoryAccessRepository();
  const scope = { tenantId: MANDATE_SCOPE.tenantId, companyId: MANDATE_SCOPE.companyId };
  const presets = access.seedPresets(scope);
  const profiles = {
    dono: presets.dono,
    financeiro: presets.financeiro,
    contratos: access.addProfile(scope, { name: 'Vendedor de contratos', grants: [
      { resource: 'contracts', actions: ['view', 'edit'], ownOnly: true },
      { resource: 'charges', actions: ['view', 'create'], ownOnly: true },
    ] }),
    vazio: access.addProfile(scope, { name: 'Sem nada', grants: [] }),
    centroB: access.addProfile(scope, { name: 'Centro B', grants: [
      { resource: 'contracts', actions: ['view', 'edit'], ownOnly: false },
      { resource: 'charges', actions: ['view', 'create', 'edit', 'delete'], ownOnly: false },
    ], scopes: { bankAccountIds: 'all', costCenterIds: ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'] } }),
  };
  for (const actor of Object.values(mandateActors)) {
    access.addMember(scope, { userId: actor.id, companyRole: actor.companyRole, tenantRole: actor.tenantRole, accessProfileId: profiles[actor.profile] });
  }
  const built = buildMandatesService({ automatico: options.automatico });
  const auditStore = new InMemoryAuditTrailStore();

  const app: FastifyInstance = Fastify();
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('authContext', undefined);
  app.decorate('access', new AccessService(access));
  app.addHook('onRequest', async (request) => {
    const name = request.headers['x-test-actor'];
    const actor = typeof name === 'string' ? mandateActors[name as MandatesActorKey] : undefined;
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
  await registerPaymentsMandatesRoutes(app, {
    backend: { repository: built.repository, owners: built.repository, transaction: (_scope, work) => built.repository.atomically(() => work(undefined)) },
    router: fakeMandateRouter(built.automatico),
    audit: new AuditTrailService({ repository: auditStore, nodeEnv: 'test' }),
    simulated: true,
    now: () => MANDATE_NOW,
  });
  await app.ready();
  return { app, repository: built.repository, automatico: built.automatico, auditStore, routes };
}
