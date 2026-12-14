import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { PRESET_PROFILE_KEYS } from '../shared/src/access-control.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { InMemoryAdditionalCompanyRepository } from '../api/src/companies/repositories/additional-company.repository.js';
import {
  additionalCompanySlug,
  canCreateAdditionalCompany,
} from '../api/src/companies/use-cases/create-additional-company.js';
import { registerCompaniesCreateRoutes } from '../api/src/plugins/companies-create.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { companiesRouteAccess } from '../api/src/access-control/route-inventory/f2-companies.js';
import { validEnv } from './helpers/env.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import '../api/src/plugins/auth.js';

/*
 * F2-H1 (F1-N): "Adicionar empresa" no mesmo login, sem banco (o SQL real está em
 * create-additional-company.integration.test.ts).
 *   - só dono ou administrador do INQUILINO cria (operador, gerente, dono só da empresa → 403);
 *   - a empresa nasce no inquilino da sessão, com os 11 perfis prontos e quem pediu como dono;
 *   - a mesma idempotencyKey devolve a mesma empresa (nada duplicado, um evento só);
 *   - CNPJ já cadastrado no mesmo inquilino → 409 COMPANY_CNPJ_DUPLICATE (outro inquilino pode);
 *   - CNPJ inválido, subtipo de outro ramo e chave curta → 400; a trilha falhou → nada criado.
 */
const tenant = 'tenant-h1';
const otherTenant = 'tenant-h1-outro';
const sessionCompany = 'company-a';
const CNPJ_A = '11.222.333/0001-81';
const CNPJ_NOVO = '98.765.432/0001-98';

const actors: Record<string, { id: string; tenantId: string; tenantRole: string; companyRole: string }> = {
  dono: { id: 'user-dono', tenantId: tenant, tenantRole: 'tenant_owner', companyRole: 'company_owner' },
  admin: { id: 'user-admin', tenantId: tenant, tenantRole: 'tenant_admin', companyRole: 'company_admin' },
  plataforma: { id: 'user-plataforma', tenantId: tenant, tenantRole: 'platform_owner', companyRole: 'platform_owner' },
  donoEmpresa: { id: 'user-dono-empresa', tenantId: tenant, tenantRole: 'manager', companyRole: 'company_owner' },
  operador: { id: 'user-operador', tenantId: tenant, tenantRole: 'operator', companyRole: 'operator' },
  outroDono: { id: 'user-outro', tenantId: otherTenant, tenantRole: 'tenant_owner', companyRole: 'company_owner' },
};

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

async function buildFixture(options: { auditFails?: boolean } = {}) {
  const repository = new InMemoryAdditionalCompanyRepository();
  repository.seedCompany({ tenantId: tenant, companyId: sessionCompany, name: 'Empresa A', cnpj: CNPJ_A });
  const audit: AuditEvent[] = [];
  const app = Fastify();
  apps.push(app);
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorate('config', ConfigService.fromEnv(validEnv()));
  app.addHook('onRequest', async (request) => {
    const name = request.headers['x-test-actor'];
    const actor = typeof name === 'string' ? actors[name] : undefined;
    if (!actor) return;
    request.authenticated = true;
    request.actor = { id: actor.id, role: actor.tenantRole, tenantId: actor.tenantId, companyId: sessionCompany, companyIds: [sessionCompany] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: actor.id, tenantId: actor.tenantId, companyId: sessionCompany,
      tenantMembership: { tenantId: actor.tenantId, actorId: actor.id, role: actor.tenantRole, status: 'active' },
      companyMembership: { tenantId: actor.tenantId, companyId: sessionCompany, actorId: actor.id, role: actor.companyRole, status: 'active' },
      tenantRole: actor.tenantRole, companyRole: actor.companyRole, status: 'active',
      allowedCompanyIds: [sessionCompany], roles: [actor.tenantRole, actor.companyRole],
    } as unknown as FastifyRequest['membershipContext'];
  });
  await registerErrorHandlerPlugin(app);
  await registerCompaniesCreateRoutes(app, app.config, {
    repository,
    audit: {
      record: async (_request: FastifyRequest, event: AuditEvent) => {
        if (options.auditFails) throw new Error('trilha fora do ar (simulado)');
        audit.push(event);
      },
    },
  });
  await app.ready();
  return { app, repository, audit };
}

async function create(app: FastifyInstance, actor: string | null, payload: Record<string, unknown>) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/companies/additional',
    headers: actor ? { 'x-test-actor': actor } : {},
    payload,
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- corpo JSON livre no teste
  return { status: response.statusCode, body: response.json() as { data: any; error: { code: string; message: string } | null } };
}

const nova = {
  legalName: 'Beta Serviços Ltda',
  tradeName: 'Beta Serviços',
  cnpj: CNPJ_NOVO,
  businessBranch: 'servicos',
  businessSubtype: 'assistencia_tecnica',
  idempotencyKey: 'nova-empresa-chave-0001',
};

describe('F2-H1: quem pode adicionar empresa', () => {
  it('operador → 403 e nada criado', async () => {
    const { app, repository, audit } = await buildFixture();
    const response = await create(app, 'operador', nova);
    expect(response.status).toBe(403);
    expect(response.body.error?.code).toBe('COMPANY_CREATE_FORBIDDEN');
    expect(response.body.error?.message).toMatch(/dono ou um administrador/u);
    expect(repository.companiesOf(tenant)).toHaveLength(1);
    expect(audit).toHaveLength(0);
  });

  it('dono só da empresa (papel do inquilino gerente) → 403: criar empresa é do inquilino', async () => {
    const { app, repository } = await buildFixture();
    expect((await create(app, 'donoEmpresa', nova)).status).toBe(403);
    expect(repository.companiesOf(tenant)).toHaveLength(1);
  });

  it('sem sessão → 401', async () => {
    const { app } = await buildFixture();
    expect((await create(app, null, nova)).status).toBe(401);
  });

  it('papéis que podem: dono, administrador do inquilino e dono da plataforma', () => {
    expect(canCreateAdditionalCompany('tenant_owner')).toBe(true);
    expect(canCreateAdditionalCompany('tenant_admin')).toBe(true);
    expect(canCreateAdditionalCompany('platform_owner')).toBe(true);
    for (const role of ['company_owner', 'company_admin', 'manager', 'operator', 'viewer', 'sales', 'financial', 'accountant', 'system', '']) {
      expect(canCreateAdditionalCompany(role)).toBe(false);
    }
  });
});

describe('F2-H1: o dono cria a empresa', () => {
  it('cria no inquilino da sessão, com 11 perfis prontos, dono vinculado e dados gravados', async () => {
    const { app, repository, audit } = await buildFixture();
    const response = await create(app, 'dono', nova);
    expect(response.status).toBe(201);
    const companyId = response.body.data.companyId as string;
    expect(companyId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(companyId).not.toBe(sessionCompany);

    const company = repository.company(companyId)!;
    expect(company).toMatchObject({ tenantId: tenant, name: 'Beta Serviços', status: 'active' });
    expect(repository.presetsOf(companyId).sort()).toEqual([...PRESET_PROFILE_KEYS].sort());
    expect(repository.membershipsOf(companyId)).toEqual([
      { userId: 'user-dono', role: 'company_owner', status: 'active', presetKey: 'dono' },
    ]);
    expect(repository.settingsOf(companyId)).toMatchObject({
      cnpj: CNPJ_NOVO,
      legalName: 'Beta Serviços Ltda',
      tradeName: 'Beta Serviços',
      businessBranch: 'servicos',
      businessSubtype: 'assistencia_tecnica',
      branchSource: 'manual',
    });
    expect(repository.operationalPlanOf(companyId)).toMatchObject({ businessType: 'servicos', activationStatus: 'profile_complete' });

    expect(audit).toEqual([expect.objectContaining({
      action: 'company.create',
      resource: 'company',
      recordId: companyId,
      scope: { tenantId: tenant, companyId },
      after: expect.objectContaining({ name: 'Beta Serviços', companiesInTenant: 2, createdFromCompanyId: sessionCompany }),
    })]);
  });

  it('administrador do inquilino cria e também vira dono da empresa nova', async () => {
    const { app, repository } = await buildFixture();
    const response = await create(app, 'admin', { ...nova, idempotencyKey: 'admin-cria-empresa-01' });
    expect(response.status).toBe(201);
    expect(repository.membershipsOf(response.body.data.companyId)).toEqual([
      { userId: 'user-admin', role: 'company_owner', status: 'active', presetKey: 'dono' },
    ]);
  });

  it('sem CNPJ e sem ramo também cria (nome é o mínimo)', async () => {
    const { app, repository } = await buildFixture();
    const response = await create(app, 'dono', { legalName: 'Ateliê da Ana', idempotencyKey: 'sem-cnpj-0000001' });
    expect(response.status).toBe(201);
    const settings = repository.settingsOf(response.body.data.companyId);
    expect(settings).toMatchObject({ cnpj: null, legalName: 'Ateliê da Ana', businessBranch: null, businessSubtype: null, branchSource: null });
    expect(repository.company(response.body.data.companyId)?.name).toBe('Ateliê da Ana');
  });

  it('repetição com a mesma chave não cria duas (mesma empresa, um evento só)', async () => {
    const { app, repository, audit } = await buildFixture();
    const first = await create(app, 'dono', nova);
    const second = await create(app, 'dono', nova);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.data).toEqual(first.body.data);
    expect(repository.companiesOf(tenant)).toHaveLength(2);
    expect(audit).toHaveLength(1);
  });

  it('repetições simultâneas com a mesma chave também viram uma empresa só', async () => {
    const { app, repository } = await buildFixture();
    const results = await Promise.all([create(app, 'dono', nova), create(app, 'dono', nova), create(app, 'dono', nova)]);
    expect(new Set(results.map((result) => result.body.data?.companyId)).size).toBe(1);
    expect(repository.companiesOf(tenant)).toHaveLength(2);
  });

  it('a chave é de quem pede: a mesma chave de outra pessoa é outro pedido', () => {
    expect(additionalCompanySlug(tenant, 'user-dono', 'chave-0000001')).toBe(additionalCompanySlug(tenant, 'user-dono', 'chave-0000001'));
    expect(additionalCompanySlug(tenant, 'user-dono', 'chave-0000001')).not.toBe(additionalCompanySlug(tenant, 'user-admin', 'chave-0000001'));
    expect(additionalCompanySlug(tenant, 'user-dono', 'chave-0000001')).toMatch(/^empresa-[a-f0-9]{24}$/u);
  });
});

describe('F2-H1: CNPJ e validação', () => {
  it('CNPJ já cadastrado no mesmo inquilino (com ou sem máscara) → 409 COMPANY_CNPJ_DUPLICATE', async () => {
    const { app, repository } = await buildFixture();
    const sameAsA = await create(app, 'dono', { ...nova, cnpj: '11222333000181', idempotencyKey: 'duplica-a-000001' });
    expect(sameAsA.status).toBe(409);
    expect(sameAsA.body.error?.code).toBe('COMPANY_CNPJ_DUPLICATE');
    expect(sameAsA.body.error?.message).toMatch(/já está cadastrado/u);

    expect((await create(app, 'dono', nova)).status).toBe(201);
    const again = await create(app, 'admin', { ...nova, idempotencyKey: 'outra-chave-00001' });
    expect(again.status).toBe(409);
    expect(again.body.error?.code).toBe('COMPANY_CNPJ_DUPLICATE');
    expect(repository.companiesOf(tenant)).toHaveLength(2);
  });

  it('o mesmo CNPJ em OUTRO inquilino não conta como duplicado', async () => {
    const { app, repository } = await buildFixture();
    const response = await create(app, 'outroDono', { ...nova, cnpj: CNPJ_A });
    expect(response.status).toBe(201);
    expect(repository.company(response.body.data.companyId)?.tenantId).toBe(otherTenant);
  });

  it('CNPJ inválido → 400 COMPANY_CNPJ_INVALID; subtipo de outro ramo, sem nome ou chave curta → 400', async () => {
    const { app, repository } = await buildFixture();
    const invalid = await create(app, 'dono', { ...nova, cnpj: '11.222.333/0001-82' });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error?.code).toBe('COMPANY_CNPJ_INVALID');
    expect((await create(app, 'dono', { ...nova, businessSubtype: 'varejo' })).status).toBe(400);
    expect((await create(app, 'dono', { ...nova, businessBranch: undefined })).status).toBe(400);
    expect((await create(app, 'dono', { ...nova, legalName: ' ' })).status).toBe(400);
    expect((await create(app, 'dono', { ...nova, idempotencyKey: 'curta' })).status).toBe(400);
    expect((await create(app, 'dono', { ...nova, extra: true })).status).toBe(400);
    expect(repository.companiesOf(tenant)).toHaveLength(1);
  });

  it('a trilha falhou → 503 e nada criado', async () => {
    const { app, repository } = await buildFixture({ auditFails: true });
    const response = await create(app, 'dono', nova);
    expect(response.status).toBe(503);
    expect(response.body.error?.code).toBe('AUDIT_WRITE_FAILED');
    expect(repository.companiesOf(tenant)).toHaveLength(1);
  });
});

describe('F2-H1: inventário de rotas', () => {
  it('a rota nova tem decisão por papel com motivo', () => {
    expect(companiesRouteAccess.name).toBe('f2-companies');
    expect(companiesRouteAccess.routes['POST /api/companies/additional']).toEqual({
      kind: 'role',
      reason: expect.stringMatching(/dono ou administrador do inquilino/u),
    });
  });
});
