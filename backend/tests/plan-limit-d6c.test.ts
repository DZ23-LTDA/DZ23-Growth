import { createHash, randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  BillingService,
  InMemoryBillingRepository,
  PlanLimitService,
  createBillingPlansFromEnv,
} from '../api/src/billing/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { FiscalFocusError, FiscalFocusService, InMemoryFiscalDocumentRepository } from '../api/src/fiscal-focus/index.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { PLAN_LIMITS } from '../shared/src/plan-matrix.js';
import { createTenantContext } from '../api/src/tenant/index.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { validEnv } from './helpers/env.js';

import type { BillingPlan, BillingPlanCode } from '../api/src/billing/index.js';
import type { FocusNfeClient } from '../api/src/fiscal-focus/index.js';
import type { IntegrationConnectionService } from '../api/src/integration-connections/index.js';
import type { InMemoryMembershipRepositoryData } from '../api/src/membership/index.js';

/**
 * F0-D6c itens 3, 4 e 5 (auditorias Codex e Qwen da D6b).
 *  3. Limite de usuários atômico; o PATCH de membro que muda papel/status passa
 *     pelo limite; a checagem vem antes de criar o usuário.
 *  4. Cota fiscal: debita só depois do insert vencer, devolve se o provedor
 *     recusar antes de emitir.
 *  5. 402 por rota: upload, WhatsApp e emissão fiscal; convite com a
 *     quantidade exata aceita.
 */

const JWT_SECRET = 'placeholder-jwt-secret-at-least-32-chars';

async function token(subject = 'platform_owner-1', role = 'platform_owner') {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    tenantId: 'tenant_1', role, allowedRoles: [role],
    allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }], isPlatformActor: role === 'platform_owner',
  }).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
    .setSubject(subject).setIssuedAt(now).setExpirationTime(now + 600)
    .sign(new TextEncoder().encode(JWT_SECRET));
}

/**
 * Empresa só com a dona (ocupa 1 vaga): no Controle (`professional`, 2 usuários desde a DEC-67)
 * cabe exatamente mais 1. Antes da DEC-67 era o Starter que tinha 2 vagas; o Essencial agora tem 1.
 * Função: o repositório em memória grava nos arrays recebidos, então cada teste tem os seus.
 */
const soDona = (): InMemoryMembershipRepositoryData => ({
  tenantMemberships: [{ actorId: 'platform_owner-1', tenantId: 'tenant_1', role: 'platform_owner', status: 'active' }],
  companyMemberships: [{ actorId: 'platform_owner-1', tenantId: 'tenant_1', companyId: 'company-1', role: 'platform_owner', status: 'active' }],
});

async function inviteApp(plan: BillingPlanCode = 'professional') {
  const context = await buildTestApp({}, { billing: cobrancaComPlano(plan, 'tenant_1', 'company-1'), membershipFallbackData: soDona() });
  const auth = { authorization: `Bearer ${await token()}` };
  const invite = (email: string, role: string) => context.app.inject({
    method: 'POST', url: '/api/users/invitations', headers: auth, payload: { email, name: 'Pessoa Teste', role },
  });
  const patch = (userId: string, payload: Record<string, unknown>) => context.app.inject({
    method: 'PATCH', url: `/api/users/${userId}/membership`, headers: auth, payload,
  });
  return { context, invite, patch };
}

describe('limite de usuários (item 3 e 5)', () => {
  it('convite: Controle com a dona aceita exatamente mais 1 usuário e recusa o seguinte com 402; o contador continua entrando', async () => {
    const { context, invite } = await inviteApp();
    try {
      const statuses: number[] = [];
      for (let index = 0; index < PLAN_LIMITS.professional.users + 1; index += 1) {
        statuses.push((await invite(`operador${index}@example.com`, 'operator')).statusCode);
      }
      expect(statuses).toEqual([200, 402, 402]);
      const refused = await invite('mais-um@example.com', 'operator');
      expect(refused.json()).toMatchObject({ code: 'PLAN_LIMIT_REACHED' });
      expect(JSON.stringify(refused.json())).toMatch(/até 2 usuários/u);
      expect((await invite('contador@example.com', 'accountant')).statusCode).toBe(200);
    } finally { await context.close(); }
  });

  it('convites simultâneos não furam o limite: com 1 vaga, só 1 de 3 entra', async () => {
    const { context, invite } = await inviteApp();
    try {
      const responses = await Promise.all(['a', 'b', 'c'].map((name) => invite(`${name}@example.com`, 'operator')));
      expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 402, 402]);
    } finally { await context.close(); }
  });

  it('convite recusado não cria o usuário (a checagem vem antes de findOrCreatePendingUser)', async () => {
    const { context, invite } = await inviteApp();
    try {
      expect((await invite('primeiro@example.com', 'operator')).statusCode).toBe(200);
      const findOrCreate = vi.spyOn(context.app.users, 'findOrCreatePendingUser');
      expect((await invite('recusado@example.com', 'operator')).statusCode).toBe(402);
      expect(findOrCreate).not.toHaveBeenCalled();
      expect(await context.app.users.getUserByEmail('recusado@example.com')).toBeUndefined();
    } finally { await context.close(); }
  });

  it('PATCH: contador → operador com o plano cheio é recusado com 402 e o papel não muda', async () => {
    const { context, invite, patch } = await inviteApp();
    try {
      const contador = (await invite('contador@example.com', 'accountant')).json().data.user.id as string;
      expect((await invite('operador@example.com', 'operator')).statusCode).toBe(200);

      const response = await patch(contador, { role: 'operator' });
      expect(response.statusCode).toBe(402);
      expect(response.json()).toMatchObject({ code: 'PLAN_LIMIT_REACHED' });
      const atual = await context.app.inject({
        method: 'GET', url: `/api/users/${contador}`, headers: { authorization: `Bearer ${await token()}` },
      });
      expect(atual.json().data.membershipRole).toBe('accountant');
    } finally { await context.close(); }
  });

  it('PATCH: suspenso → ativo com o plano cheio é recusado; com vaga, passa', async () => {
    const { context, invite, patch } = await inviteApp();
    try {
      const primeiro = (await invite('primeiro@example.com', 'operator')).json().data.user.id as string;
      expect((await patch(primeiro, { status: 'suspended' })).statusCode).toBe(200);
      const segundo = (await invite('segundo@example.com', 'operator')).json().data.user.id as string;
      expect(segundo).toBeDefined();

      const reativar = await patch(primeiro, { status: 'active' });
      expect(reativar.statusCode).toBe(402);

      expect((await patch(segundo, { status: 'revoked' })).statusCode).toBe(200);
      expect((await patch(primeiro, { status: 'active' })).statusCode).toBe(200);
    } finally { await context.close(); }
  });

  it('PATCH que não ocupa vaga nova (operador → gerente) passa com o plano cheio', async () => {
    const { context, invite, patch } = await inviteApp();
    try {
      const operador = (await invite('operador@example.com', 'operator')).json().data.user.id as string;
      expect((await patch(operador, { role: 'manager' })).statusCode).toBe(200);
    } finally { await context.close(); }
  });
});

describe('reconvite e aceite de quem saiu (auditoria DeepSeek D6c O1)', () => {
  const systemContext = () => createTenantContext({
    identity: { tenantId: 'tenant_1', companyId: 'company-1' },
    scope: 'company',
    source: 'system_operation',
    policy: { requireTenant: true, requireCompany: true, allowSystemOperation: true, allowedCompanyIds: ['company-1'] },
    systemOperation: true,
  });

  it('Controle com 2 ocupando vaga não passa a 3 reconvidando ex-membro revogado', async () => {
    const { context, invite, patch } = await inviteApp();
    try {
      const antigo = (await invite('antigo@example.com', 'operator')).json().data.user.id as string;
      expect((await patch(antigo, { status: 'revoked' })).statusCode).toBe(200);
      expect((await invite('novo@example.com', 'operator')).statusCode).toBe(200);

      const reconvite = await invite('antigo@example.com', 'operator');
      expect(reconvite.statusCode).toBe(402);
      expect(reconvite.json()).toMatchObject({ code: 'PLAN_LIMIT_REACHED' });
    } finally { await context.close(); }
  });

  it('com vaga, o reconvite volta a convidado com o papel pedido', async () => {
    const { context, invite, patch } = await inviteApp();
    try {
      const antigo = (await invite('antigo@example.com', 'operator')).json().data.user.id as string;
      expect((await patch(antigo, { status: 'revoked' })).statusCode).toBe(200);
      const reconvite = await invite('antigo@example.com', 'operator');
      expect(reconvite.statusCode).toBe(200);
      expect(reconvite.json().data.user).toMatchObject({ membershipStatus: 'invited', membershipRole: 'operator' });
    } finally { await context.close(); }
  });

  it('aceitar um convite antigo não reativa associação revogada', async () => {
    const { context, invite, patch } = await inviteApp();
    try {
      const antigo = (await invite('antigo@example.com', 'operator')).json().data.user.id as string;
      expect((await patch(antigo, { status: 'revoked' })).statusCode).toBe(200);
      const result = await context.app.membership.activateInvitedMemberships(systemContext(), {
        tenantId: 'tenant_1', companyId: 'company-1', actorId: antigo,
      });
      expect(result.companyMembership).toBeUndefined();
      const atual = await context.app.inject({ method: 'GET', url: `/api/users/${antigo}`, headers: { authorization: `Bearer ${await token()}` } });
      expect(atual.json().data.membershipStatus).toBe('revoked');
    } finally { await context.close(); }
  });

  it('aceitar convite pendente ativa', async () => {
    const { context, invite } = await inviteApp();
    try {
      const convidado = (await invite('convidado@example.com', 'operator')).json().data.user.id as string;
      const result = await context.app.membership.activateInvitedMemberships(systemContext(), {
        tenantId: 'tenant_1', companyId: 'company-1', actorId: convidado,
      });
      expect(result.companyMembership?.status).toBe('active');
    } finally { await context.close(); }
  });
});

describe('limite com assinatura em teste grátis (auditoria DeepSeek D6c #20)', () => {
  it('trialing no prazo aplica os limites do plano; trialing vencido recusa com licença exigida', async () => {
    const plans = createBillingPlansFromEnv(ConfigService.fromEnv(validEnv()).env);
    const planId = plans.find((plan) => plan.code === 'starter')!.id;
    const now = new Date();
    const trial = (companyId: string, trialEndsAt: Date) => ({
      id: randomUUID(), tenantId: 't1', companyId, billingCustomerId: randomUUID(), planId, status: 'trialing' as const,
      interval: 'monthly' as const, trialEndsAt: trialEndsAt.toISOString(), cancelAtPeriodEnd: false,
      createdAt: now.toISOString(), updatedAt: now.toISOString(),
    });
    const limits = new PlanLimitService(new InMemoryBillingRepository({
      plans,
      subscriptions: [trial('no-prazo', new Date(now.getTime() + 86_400_000)), trial('vencido', new Date(now.getTime() - 86_400_000))],
    }));

    await expect(limits.assertCanAdd({ tenantId: 't1', companyId: 'no-prazo', key: 'users', current: PLAN_LIMITS.starter.users - 1 })).resolves.toBeUndefined();
    await expect(limits.assertCanAdd({ tenantId: 't1', companyId: 'no-prazo', key: 'users', current: PLAN_LIMITS.starter.users }))
      .rejects.toMatchObject({ code: 'PLAN_LIMIT_REACHED' });
    await expect(limits.consume({ tenantId: 't1', companyId: 'vencido', key: 'fiscalDocumentsPerMonth' }))
      .rejects.toMatchObject({ code: 'BILLING_LICENSE_REQUIRED', statusCode: 402 });
  });
});

describe('PlanLimitService.withCountedLimit: trava por empresa', () => {
  it('serializa a contagem + inserção da mesma empresa e não trava outra empresa', async () => {
    const plans = createBillingPlansFromEnv(ConfigService.fromEnv(validEnv()).env);
    // Plano de 2 vagas (Controle desde a DEC-67), para 3 tentativas disputarem 2 vagas.
    const planId = plans.find((plan) => plan.code === 'professional')!.id;
    const now = new Date().toISOString();
    const limits = new PlanLimitService(new InMemoryBillingRepository({
      plans,
      subscriptions: ['c1', 'c2'].map((companyId) => ({
        id: randomUUID(), tenantId: 't1', companyId, billingCustomerId: randomUUID(), planId, status: 'active' as const,
        interval: 'monthly' as const, currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(), cancelAtPeriodEnd: false, createdAt: now, updatedAt: now,
      })),
    }));
    const seats = new Map<string, number>([['c1', 0], ['c2', 0]]);
    const add = (companyId: string) => limits.withCountedLimit({ tenantId: 't1', companyId, key: 'users' }, async (assertRoom) => {
      const current = seats.get(companyId)!;
      await new Promise((resolve) => setTimeout(resolve, 5));
      await assertRoom(current);
      seats.set(companyId, current + 1);
    });

    const results = await Promise.allSettled([add('c1'), add('c1'), add('c1'), add('c2'), add('c2')]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(4);
    expect(seats.get('c1')).toBe(2);
    expect(seats.get('c2')).toBe(2);
  });
});

const fiscalContext = {
  tenantId: 'tenant-fiscal', companyId: 'company-fiscal', actorId: 'user-1', requestId: 'request-1',
};

function fiscalSetup(issue: ReturnType<typeof vi.fn>) {
  const plans = createBillingPlansFromEnv(ConfigService.fromEnv(validEnv()).env);
  const planId = plans.find((plan) => plan.code === 'starter')!.id;
  const now = new Date().toISOString();
  const limits = new PlanLimitService(new InMemoryBillingRepository({
    plans,
    subscriptions: [{
      id: randomUUID(), tenantId: fiscalContext.tenantId, companyId: fiscalContext.companyId, billingCustomerId: randomUUID(),
      planId, status: 'active', interval: 'monthly', currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(), cancelAtPeriodEnd: false, createdAt: now, updatedAt: now,
    }],
  }));
  const repository = new InMemoryFiscalDocumentRepository();
  const service = new FiscalFocusService({
    repository,
    integrations: { resolveRuntimeCredential: vi.fn(async () => ({ apiKey: 'focus-secret', baseUrl: 'https://homologacao.focusnfe.com.br' })) } as unknown as IntegrationConnectionService,
    client: { issue } as unknown as FocusNfeClient,
    issueQuota: {
      assertAvailable: (scope) => limits.assertMonthlyAvailable({ ...scope, key: 'fiscalDocumentsPerMonth' }),
      consume: (scope) => limits.consume({ ...scope, key: 'fiscalDocumentsPerMonth' }).then(() => undefined),
      refund: (scope) => limits.refund({ ...scope, key: 'fiscalDocumentsPerMonth' }),
    },
  });
  const used = () => limits.monthlyUsage({ ...fiscalContext, key: 'fiscalDocumentsPerMonth' });
  return { limits, repository, service, used };
}

const issued = { httpStatus: 202, providerStatus: 'processando_autorizacao', payload: { status: 'processando_autorizacao' } };
const request = (reference: string, idempotencyKey: string) => ({
  type: 'nfe' as const, reference, payload: { natureza_operacao: 'Venda' }, idempotencyKey,
});

describe('cota fiscal (item 4): debita quando a nota sai de fato', () => {
  it('replay da mesma chave não gasta outra nota', async () => {
    const { service, used } = fiscalSetup(vi.fn(async () => issued));
    await service.issue(fiscalContext, request('NFEQUOTA1', 'fiscal-quota-key-0001'));
    await service.issue(fiscalContext, request('NFEQUOTA1', 'fiscal-quota-key-0001'));
    expect(await used()).toBe(1);
  });

  it('provedor recusou antes de emitir (rejeição) devolve a nota', async () => {
    const issue = vi.fn(async () => { throw new FiscalFocusError('FISCAL_PROVIDER_REJECTED', 'recusada', 422); });
    const { service, used } = fiscalSetup(issue);
    await expect(service.issue(fiscalContext, request('NFEQUOTA2', 'fiscal-quota-key-0002'))).rejects.toBeInstanceOf(FiscalFocusError);
    expect(await used()).toBe(0);
  });

  it('provedor sem resposta (timeout: pode ter emitido) não devolve', async () => {
    const issue = vi.fn(async () => { throw new FiscalFocusError('FISCAL_PROVIDER_TIMEOUT', 'sem resposta', 504); });
    const { service, used } = fiscalSetup(issue);
    await expect(service.issue(fiscalContext, request('NFEQUOTA3', 'fiscal-quota-key-0003'))).rejects.toBeInstanceOf(FiscalFocusError);
    expect(await used()).toBe(1);
  });

  it('sem cota recusa com 402 antes de reservar a referência; a mesma chave funciona depois', async () => {
    const issue = vi.fn(async () => issued);
    const { limits, repository, service } = fiscalSetup(issue);
    for (let index = 0; index < PLAN_LIMITS.starter.fiscalDocumentsPerMonth; index += 1) {
      await limits.consume({ ...fiscalContext, key: 'fiscalDocumentsPerMonth' });
    }
    await expect(service.issue(fiscalContext, request('NFEQUOTA4', 'fiscal-quota-key-0004')))
      .rejects.toMatchObject({ code: 'PLAN_LIMIT_REACHED', statusCode: 402 });
    expect(issue).not.toHaveBeenCalled();
    expect(repository.records).toHaveLength(0);
  });
});

function planWithLimits(code: BillingPlanCode, override: Partial<BillingPlan['limits']>) {
  const plans = createBillingPlansFromEnv(ConfigService.fromEnv(validEnv()).env);
  return plans.map((plan) => (plan.code === code ? { ...plan, limits: { ...plan.limits, ...override } } : plan));
}

function billingWith(plans: BillingPlan[], code: BillingPlanCode) {
  const now = new Date().toISOString();
  return new BillingService(new InMemoryBillingRepository({
    plans,
    subscriptions: [{
      id: randomUUID(), tenantId: 'tenant_1', companyId: 'company-1', billingCustomerId: randomUUID(),
      planId: plans.find((plan) => plan.code === code)!.id, status: 'active', interval: 'monthly',
      currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      cancelAtPeriodEnd: false, createdAt: now, updatedAt: now,
    }],
  }), { stripeWebhookSecret: 'whsec_test' });
}

function semAssinatura() {
  return new BillingService(new InMemoryBillingRepository({ plans: createBillingPlansFromEnv(ConfigService.fromEnv(validEnv()).env) }), { stripeWebhookSecret: 'whsec_test' });
}

const pdf = Buffer.from('%PDF-1.7\ndocument bytes\n%%EOF');
const documentBody = { filename: 'contrato.pdf', mimeType: 'application/pdf', sizeBytes: pdf.byteLength, sha256: createHash('sha256').update(pdf).digest('hex') };

describe('402 por rota (item 5)', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  async function uploadDocument(billing: BillingService) {
    const context = await buildTestApp({}, { billing });
    try {
      return await context.app.inject({
        method: 'POST', url: '/api/documents/uploads',
        headers: { authorization: `Bearer ${await token('manager-1', 'manager')}`, 'idempotency-key': 'document-upload-402-test-0001' },
        payload: documentBody,
      });
    } finally { await context.close(); }
  }

  async function uploadAsset(billing: BillingService) {
    const context = await buildTestApp({}, { billing });
    try {
      return await context.app.inject({
        method: 'POST', url: '/api/assets/upload-requests',
        // F1-FIX14: logo é configuração (settings.edit); o gerente tem o perfil de administrador.
        headers: { authorization: `Bearer ${await token('manager-1', 'manager')}` },
        payload: { purpose: 'logo', filename: 'marca.png', mimeType: 'image/png', sizeBytes: 64, sha256: 'a'.repeat(64) },
      });
    } finally { await context.close(); }
  }

  it('upload de documento: sem assinatura → 402 BILLING_LICENSE_REQUIRED; plano sem espaço → 402 PLAN_LIMIT_REACHED', async () => {
    const semLicenca = await uploadDocument(semAssinatura());
    expect(semLicenca.statusCode).toBe(402);
    expect(semLicenca.json()).toMatchObject({ code: 'BILLING_LICENSE_REQUIRED' });

    const cheio = await uploadDocument(billingWith(planWithLimits('starter', { storageGb: 0 }), 'starter'));
    expect(cheio.statusCode).toBe(402);
    expect(cheio.json()).toMatchObject({ code: 'PLAN_LIMIT_REACHED' });
  });

  it('upload de logo/anexo: sem assinatura → 402 BILLING_LICENSE_REQUIRED; plano sem espaço → 402 PLAN_LIMIT_REACHED', async () => {
    const semLicenca = await uploadAsset(semAssinatura());
    expect(semLicenca.statusCode).toBe(402);
    expect(semLicenca.json()).toMatchObject({ code: 'BILLING_LICENSE_REQUIRED' });

    const cheio = await uploadAsset(billingWith(planWithLimits('starter', { storageGb: 0 }), 'starter'));
    expect(cheio.statusCode).toBe(402);
    expect(cheio.json()).toMatchObject({ code: 'PLAN_LIMIT_REACHED' });
  });

  async function connectWhatsApp(billing: BillingService) {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })));
    const context = await buildTestApp({
      EVOLUTION_URL: 'http://evolution-test:8080',
      EVOLUTION_API_KEY: 'evolution-global-key',
      EVOLUTION_INSTANCE_DEFAULT: 'dz23-primary',
      API_PUBLIC_URL: 'https://api.dz23.com.br',
    }, { billing });
    try {
      return await context.app.inject({ method: 'POST', url: '/api/whatsapp/evolution/connect', headers: { authorization: `Bearer ${await token()}` } });
    } finally { await context.close(); }
  }

  it('conexão de WhatsApp: sem assinatura → 402 BILLING_LICENSE_REQUIRED; plano sem número livre → 402 PLAN_LIMIT_REACHED', async () => {
    const semLicenca = await connectWhatsApp(semAssinatura());
    expect(semLicenca.statusCode).toBe(402);
    expect(semLicenca.json()).toMatchObject({ code: 'BILLING_LICENSE_REQUIRED' });

    const cheio = await connectWhatsApp(billingWith(planWithLimits('starter', { whatsappNumbers: 0 }), 'starter'));
    expect(cheio.statusCode).toBe(402);
    expect(cheio.json()).toMatchObject({ code: 'PLAN_LIMIT_REACHED' });
  });

  async function issueFiscal(billing: BillingService, prepare?: (billing: BillingService) => Promise<void>) {
    const access = new InMemoryWorkspaceModuleAccessService();
    access.enable({ tenantId: 'tenant_1', companyId: 'company-1' }, 'fiscal');
    await prepare?.(billing);
    const context = await buildTestApp({}, { billing, moduleAccess: access });
    try {
      return await context.app.inject({
        method: 'POST', url: '/api/fiscal/documents',
        headers: { authorization: `Bearer ${await token('tenant_admin-1', 'tenant_admin')}`, 'idempotency-key': 'fiscal-402-route-test-0001' },
        payload: { type: 'nfe', reference: 'NFE402ROUTE1', payload: { natureza_operacao: 'Venda' } },
      });
    } finally { await context.close(); }
  }

  it('emissão fiscal: sem assinatura → 402 BILLING_LICENSE_REQUIRED; cota do mês esgotada → 402 PLAN_LIMIT_REACHED', async () => {
    const semLicenca = await issueFiscal(semAssinatura());
    expect(semLicenca.statusCode).toBe(402);
    expect(semLicenca.json()).toMatchObject({ code: 'BILLING_LICENSE_REQUIRED' });

    const cheio = await issueFiscal(billingWith(createBillingPlansFromEnv(ConfigService.fromEnv(validEnv()).env), 'starter'), async (billing) => {
      for (let index = 0; index < PLAN_LIMITS.starter.fiscalDocumentsPerMonth; index += 1) {
        await billing.limits.consume({ tenantId: 'tenant_1', companyId: 'company-1', key: 'fiscalDocumentsPerMonth' });
      }
    });
    expect(cheio.statusCode).toBe(402);
    expect(cheio.json()).toMatchObject({ code: 'PLAN_LIMIT_REACHED' });
  });
});
