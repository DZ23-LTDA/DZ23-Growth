import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';

import { AccessService } from '../../api/src/access-control/access.service.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../../api/src/audit-trail/index.js';
import { ConfigService } from '../../api/src/config/config.service.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, inMemoryFinanceLedgerDeps } from '../../api/src/finance/ledger/ledger.service.js';
import { inMemoryFinanceTitlesBackend } from '../../api/src/finance/ledger/titles.service.js';
import { InMemoryFinanceSetupRepository } from '../../api/src/finance/setup/index.js';
import { inMemoryReconciliationApiBackend, registerBankingReconciliationRoutes } from '../../api/src/plugins/banking-reconciliation.js';
import { registerErrorHandlerPlugin } from '../../api/src/plugins/error-handler.js';
import { InMemoryAccessRepository } from './in-memory-access.repository.js';
import { validEnv } from './env.js';

import type { FastifyRequest } from 'fastify';
import type { AccessGrant, AccessScopes, PresetProfileKey } from '../../api/src/access-control/access.types.js';
import type { AuditSink } from '../../api/src/audit-trail/index.js';
import type { FinanceScope } from '../../api/src/finance/setup/index.js';
import '../../api/src/plugins/auth.js';

/*
 * F3-D5: app de teste da API de conciliação (sem banco). Razão, cadastros, conciliação e linhas do
 * extrato em memória (`inMemoryReconciliationApiBackend`); perfis prontos + "só a conta B" + perfil vazio.
 */
export const tenant = 'tenant-d5';
export const companyA = 'company-a';
export const scopeA: FinanceScope = { tenantId: tenant, companyId: companyA };
export const NOW = () => new Date('2027-04-20T15:00:00Z');

export type ActorKey = 'dono' | 'financeiro' | 'contador' | 'vendedor' | 'vazio' | 'contaB';
const actors: Record<ActorKey, { id: string; companyRole: string; tenantRole: string }> = {
  dono: { id: 'user-dono', companyRole: 'company_owner', tenantRole: 'tenant_owner' },
  financeiro: { id: 'user-fin', companyRole: 'operator', tenantRole: 'operator' },
  contador: { id: 'user-contador', companyRole: 'operator', tenantRole: 'operator' },
  vendedor: { id: 'user-vendedor', companyRole: 'operator', tenantRole: 'operator' },
  vazio: { id: 'user-vazio', companyRole: 'operator', tenantRole: 'operator' },
  contaB: { id: 'user-conta-b', companyRole: 'operator', tenantRole: 'operator' },
};
export const actorId = (key: ActorKey) => actors[key].id;

const ALL_ACTIONS: AccessGrant['actions'] = ['view', 'create', 'edit', 'delete', 'approve'];

export type ApiBody = { data: any; error: { code: string; message: string; details?: any } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

export async function buildReconciliationFixture(options: { audit?: AuditSink; actorNames?: (ids: readonly string[]) => Promise<ReadonlyMap<string, string | null>> } = {}) {
  const setup = new InMemoryFinanceSetupRepository({ now: NOW });
  await setup.provisionDefaults(scopeA);
  const accountA = await setup.saveBankAccount(null, scopeA, { name: 'Banco A', kind: 'corrente', openingDate: '2027-01-01', openingBalanceCents: 100_000 }, 'u');
  const accountB = await setup.saveBankAccount(null, scopeA, { name: 'Banco B', kind: 'corrente', openingDate: '2027-01-01' }, 'u');
  const parties = new InMemoryFinancePartyReader();
  const titles = inMemoryFinanceTitlesBackend({ setup, parties, now: NOW });
  const backend = inMemoryReconciliationApiBackend({ titles, now: NOW });
  const ledgerAudit = async () => undefined;
  const ledgerService = new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger: titles.ledger, setup, parties, now: NOW, audit: ledgerAudit }));

  const access = new InMemoryAccessRepository();
  const presets = access.seedPresets(scopeA);
  const empty = access.addProfile(scopeA, { name: 'Sem nada', grants: [] });
  const onlyB: AccessScopes = { bankAccountIds: [accountB.id], costCenterIds: 'all' };
  const accountBProfile = access.addProfile(scopeA, {
    name: 'Financeiro da conta B',
    grants: [
      { resource: 'reconciliation', actions: [...ALL_ACTIONS], ownOnly: false },
      { resource: 'finance_receivables', actions: [...ALL_ACTIONS], ownOnly: false },
      { resource: 'finance_payables', actions: [...ALL_ACTIONS], ownOnly: false },
    ],
    scopes: onlyB,
  });
  const profileOf = (key: ActorKey) => (key === 'vazio' ? empty : key === 'contaB' ? accountBProfile : presets[key as PresetProfileKey]);
  for (const [key, actor] of Object.entries(actors) as Array<[ActorKey, (typeof actors)[ActorKey]]>) {
    access.addMember(scopeA, { userId: actor.id, companyRole: actor.companyRole, tenantRole: actor.tenantRole, accessProfileId: profileOf(key) });
  }
  const auditStore = new InMemoryAuditTrailStore();

  const app = Fastify();
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('authContext', undefined);
  app.decorate('access', new AccessService(access));
  app.decorate('config', ConfigService.fromEnv(validEnv()));
  app.addHook('onRequest', async (request) => {
    const name = request.headers['x-test-actor'];
    const actor = typeof name === 'string' ? actors[name as ActorKey] : undefined;
    if (!actor) return;
    request.authenticated = true;
    request.actor = { id: actor.id, role: actor.companyRole === 'company_owner' ? 'tenant_owner' : 'operator', tenantId: tenant, companyId: companyA, companyIds: [companyA] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: actor.id,
      tenantId: tenant,
      companyId: companyA,
      tenantMembership: { tenantId: tenant, actorId: actor.id, role: actor.tenantRole, status: 'active' },
      companyMembership: { tenantId: tenant, companyId: companyA, actorId: actor.id, role: actor.companyRole, status: 'active' },
      tenantRole: actor.tenantRole,
      companyRole: actor.companyRole,
      status: 'active',
      allowedCompanyIds: [companyA],
      allowedBusinessUnitIds: [],
      roles: [actor.tenantRole, actor.companyRole],
    } as unknown as FastifyRequest['membershipContext'];
  });
  const routes: string[] = [];
  app.addHook('onRoute', (route) => {
    for (const method of [route.method].flat()) if (method !== 'HEAD') routes.push(`${method} ${route.url}`);
  });
  await registerErrorHandlerPlugin(app);
  await registerBankingReconciliationRoutes(app, { backend, audit: options.audit ?? new AuditTrailService({ repository: auditStore, nodeEnv: 'test' }), now: NOW,
    ...(options.actorNames ? { actorNames: options.actorNames } : {}) });
  await app.ready();

  const categories = async (kind: 'receita' | 'despesa') => setup.listCategories(null, scopeA, { kind });
  const tarifas = (await categories('despesa')).find((category) => category.name === 'Tarifas bancárias')!;
  const receita = (await categories('receita')).find((category) => category.systemKey === null && category.active)!;

  /** Linha pendente do extrato (memória). */
  const addLine = (input: { bankAccountId: string; postedOn: string; amountCents: number; description: string; counterpartyDocument?: string }) =>
    backend.putTransaction(scopeA, { id: randomUUID(), bankAccountId: input.bankAccountId, postedOn: input.postedOn, amountCents: input.amountCents,
      description: input.description, counterpartyName: null, counterpartyDocument: input.counterpartyDocument ?? null, duplicateOf: null });

  /** Título já baixado na conta (como a baixa do aviso da cobrança). Devolve o id da baixa. */
  const settledTitle = async (input: { direction: 'receber' | 'pagar'; amountCents: number; paidOn: string; bankAccountId: string }) => {
    const category = input.direction === 'receber' ? receita : tarifas;
    const view = await ledgerService.createDocument(null, { actorId: 'u', access: 'system', via: 'api' }, scopeA, {
      direction: input.direction, description: 'Título pago', competenceDate: input.paidOn, origin: 'manual', ownerId: 'user-fin',
      allocations: [{ categoryId: category.id, amountCents: input.amountCents }], installments: [{ dueDate: input.paidOn, amountCents: input.amountCents }],
      idempotencyKey: `t-${randomUUID()}`, settleNow: { paidOn: input.paidOn, bankAccountId: input.bankAccountId, method: 'pix' },
    });
    const aggregate = await titles.ledger.findDocument(null, scopeA, view.document.id);
    return aggregate!.settlements[0]!.id;
  };

  /** Título em aberto (uma parcela). Devolve o id da parcela. */
  const openTitle = async (input: { direction: 'receber' | 'pagar'; amountCents: number; dueDate: string }) => {
    const category = input.direction === 'receber' ? receita : tarifas;
    const view = await ledgerService.createDocument(null, { actorId: 'u', access: 'system', via: 'api' }, scopeA, {
      direction: input.direction, description: 'Título em aberto', competenceDate: input.dueDate, origin: 'manual', ownerId: 'user-fin',
      allocations: [{ categoryId: category.id, amountCents: input.amountCents }], installments: [{ dueDate: input.dueDate, amountCents: input.amountCents }],
      idempotencyKey: `t-${randomUUID()}`,
    });
    return view.installments[0]!.id;
  };

  const request = async (actor: ActorKey | null, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) => {
    const response = await app.inject({ method, url, headers: actor ? { 'x-test-actor': actor } : {}, ...(payload === undefined ? {} : { payload: payload as object }) });
    return { status: response.statusCode, body: (response.body ? response.json() : {}) as ApiBody };
  };

  return { app, backend, titles, setup, ledgerService, auditStore, routes, accountA, accountB, tarifas, receita, addLine, settledTitle, openTitle, request, parties };
}
