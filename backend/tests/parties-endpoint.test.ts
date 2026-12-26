import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';
import { partiesRouteAccess } from '../api/src/access-control/route-inventory/f2-pessoas.js';
import { ROUTE_ACCESS_FRAGMENTS } from '../api/src/access-control/route-inventory/index.js';
import { inMemoryPartiesStore } from '../api/src/parties/index.js';
import { registerPartiesRoutes } from '../api/src/plugins/parties.js';
import {
  ACCESS_TEST_COMPANY,
  ACCESS_TEST_TENANT,
  EMPTY_ACCESS,
  accessTestMemberData,
  errorCode,
  sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { AccessGrant, EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditSink } from '../api/src/audit-trail/index.js';
import type { HttpMethod } from './helpers/access-members.js';

/*
 * F2-B3: API de pessoas (clientes, fornecedores e transportadoras) no app de teste, sem banco
 * (repositório em memória; o Postgres real está em parties-endpoint.integration.test.ts).
 * O pipeline é o de produção: sessão (JWT) → empresa da sessão → RBAC → perfil de acesso → zod →
 * serviço numa transação → auditoria na transação.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };

// Sintéticos com DV válido, só para teste.
const CNPJ = '11.222.333/0001-81';
const CNPJ_ALFA = '12.ABC.345/01DE-35';
const CPF = '123.456.789-09';
const CPF_INVALIDO = '123.456.789-00';

function grants(list: ReadonlyArray<readonly [AccessGrant['resource'], AccessGrant['actions'], boolean?]>): EffectiveAccess {
  return {
    profileId: 'custom', profileName: 'Personalizado', isOwner: false,
    grants: list.map(([resource, actions, ownOnly = false]) => ({ resource, actions: [...actions], ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

function preset(key: PresetProfileKey): EffectiveAccess {
  const profile = PRESET_PROFILES[key];
  return {
    profileId: `preset:${key}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

/** Perfil de cada membro de teste. Membro sem perfil aqui: o teste falha (nada de perfil permissivo por padrão). */
const PROFILES: Record<string, EffectiveAccess> = {
  'dono-1': preset('dono'),
  'admin-1': preset('administrador'),
  'financeiro-1': preset('financeiro'),
  'vendedor-1': preset('vendedor'),
  'leitura-1': preset('somente_leitura'),
  // Comprador "só de fornecedores": o preset comprador da A2 também vê clientes; aqui o perfil
  // personalizado prova a regra "fornecedor sem clientes".
  'atendente-1': grants([['suppliers', ['view', 'create', 'edit']], ['products', ['view']]]),
  // Vendedor com clientes "só os seus" (perfil personalizado).
  'contador-1': grants([['customers', ['view', 'create', 'edit', 'delete'], true]]),
};

const COMPRADOR = 'atendente-1';
const PARTY_DOCUMENT_UNAVAILABLE_MESSAGE = 'Não foi possível usar este documento. Peça a quem administra os cadastros.';
const SO_OS_SEUS = 'contador-1';

type Fixture = Awaited<ReturnType<typeof buildFixture>>;
const fixtures: Fixture[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.context.close();
});

async function buildFixture(options: { audit?: AuditSink; profiles?: Record<string, EffectiveAccess> } = {}) {
  const store = inMemoryPartiesStore();
  const parties = { store, ...(options.audit ? { audit: options.audit } : {}) };
  // Junção (helpers/app.ts → buildApp): a opção `parties` chega ao registerPartiesRoutes do app.ts.
  // Antes da junção aplicada, o próprio teste registra as rotas com as mesmas dependências.
  const testOptions = { ...accessTestMemberData(), parties };
  const context = await buildTestApp({}, testOptions);
  if (!context.app.hasRoute({ method: 'GET', url: '/api/parties' })) await registerPartiesRoutes(context.app, parties);
  await context.app.ready();
  const profiles = options.profiles ?? PROFILES;
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    const profile = profiles[request.actor?.id ?? ''];
    if (!profile) throw new Error(`perfil de teste ausente para ${request.actor?.id ?? '(sem ator)'}`);
    return profile;
  });
  const fixture = { context, store, app: context.app };
  fixtures.push(fixture);
  return fixture;
}

type Body = { success: boolean; data: Record<string, unknown> & { id?: string; items?: Array<Record<string, unknown>>; total?: number }; error: { code: string; message: string; details: Record<string, unknown> } | null };

function body(response: { body: string }): Body {
  return JSON.parse(response.body) as Body;
}

let keySeq = 0;
function key(): string {
  keySeq += 1;
  return `chave-teste-${keySeq}-${Date.now()}`;
}

function supplierPayload(overrides: Record<string, unknown> = {}) {
  return {
    idempotencyKey: key(),
    kind: 'pj',
    roles: ['supplier'],
    name: 'Distribuidora Alfa Ltda',
    document: CNPJ,
    stateRegistration: '110.042.490.114',
    stateRegistrationUf: 'SP',
    taxpayerIndicator: 'contribuinte',
    ...overrides,
  };
}

function customerPfPayload(overrides: Record<string, unknown> = {}) {
  return {
    idempotencyKey: key(),
    kind: 'pf',
    roles: ['customer'],
    name: 'João da Silva',
    document: CPF,
    email: 'joao@exemplo.test',
    ...overrides,
  };
}

async function create(fixture: Fixture, actor: string, payload: Record<string, unknown>) {
  return sendAs(fixture.app, actor, { method: 'POST', url: '/api/parties', payload });
}

describe('F2-B3: POST /api/parties', () => {
  it('sem sessão: 401 e nada gravado', async () => {
    const fixture = await buildFixture();
    const response = await fixture.app.inject({ method: 'POST', url: '/api/parties', payload: supplierPayload() });
    expect(response.statusCode).toBe(401);
    expect((await fixture.store.repository.list(SCOPE, { page: 1, pageSize: 10 })).total).toBe(0);
  });

  it('comprador (só fornecedores) cria fornecedor: 201 com o cadastro normalizado e auditoria party.create', async () => {
    const fixture = await buildFixture();
    const response = await create(fixture, COMPRADOR, supplierPayload());
    expect(response.statusCode).toBe(201);
    const created = body(response).data;
    expect(created).toMatchObject({
      kind: 'pj', roles: ['supplier'], name: 'Distribuidora Alfa Ltda', ownerId: COMPRADOR,
      document: { kind: 'cnpj', value: '11222333000181' }, stateRegistration: '110042490114', stateRegistrationUf: 'SP',
    });
    const events = fixture.context.auditTrail.rows.filter((row) => row.action === 'party.create');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ resource: 'parties', recordId: created.id, actorId: COMPRADOR, companyId: ACCESS_TEST_COMPANY });
  });

  it('comprador (só fornecedores) não cria cliente nem lista clientes: 403 ACCESS_ACTION_DENIED', async () => {
    const fixture = await buildFixture();
    const createCustomer = await create(fixture, COMPRADOR, customerPfPayload());
    expect(createCustomer.statusCode).toBe(403);
    expect(errorCode(createCustomer.body)).toBe('ACCESS_ACTION_DENIED');
    const list = await sendAs(fixture.app, COMPRADOR, { method: 'GET', url: '/api/parties?role=customer' });
    expect(list.statusCode).toBe(403);
    expect(errorCode(list.body)).toBe('ACCESS_ACTION_DENIED');
    expect((await sendAs(fixture.app, COMPRADOR, { method: 'GET', url: '/api/parties?role=supplier' })).statusCode).toBe(200);
  });

  it('o preset comprador da A2 também vê clientes (a lista de clientes não é 403 para ele)', async () => {
    const fixture = await buildFixture({ profiles: { ...PROFILES, [COMPRADOR]: preset('comprador') } });
    expect((await sendAs(fixture.app, COMPRADOR, { method: 'GET', url: '/api/parties?role=customer' })).statusCode).toBe(200);
  });

  it('perfil vazio: 403 antes de validar o corpo (corpo inválido não vira 400)', async () => {
    const fixture = await buildFixture({ profiles: { ...PROFILES, 'admin-1': EMPTY_ACCESS } });
    const response = await create(fixture, 'admin-1', { qualquer: 'coisa' });
    expect(response.statusCode).toBe(403);
    expect(errorCode(response.body)).toBe('ACCESS_ACTION_DENIED');
  });

  it('CPF com dígito errado: 400 PARTY_DOCUMENT_INVALID; CPF em pessoa jurídica também', async () => {
    const fixture = await buildFixture();
    const invalid = await create(fixture, 'vendedor-1', customerPfPayload({ document: CPF_INVALIDO }));
    expect(invalid.statusCode).toBe(400);
    expect(errorCode(invalid.body)).toBe('PARTY_DOCUMENT_INVALID');
    const wrongKind = await create(fixture, 'vendedor-1', customerPfPayload({ kind: 'pj', document: CPF }));
    expect(wrongKind.statusCode).toBe(400);
    expect(errorCode(wrongKind.body)).toBe('PARTY_DOCUMENT_INVALID');
  });

  it('CNPJ alfanumérico válido é aceito e gravado normalizado', async () => {
    const fixture = await buildFixture();
    const response = await create(fixture, 'admin-1', supplierPayload({ document: CNPJ_ALFA, stateRegistration: undefined, stateRegistrationUf: undefined }));
    expect(response.statusCode).toBe(201);
    expect(body(response).data.document).toEqual({ kind: 'cnpj', value: '12ABC34501DE35' });
  });

  it('inscrição estadual com dígito errado: 400 PARTY_IE_INVALID com a UF; sem UF também; ISENTO passa', async () => {
    const fixture = await buildFixture();
    const wrong = await create(fixture, 'admin-1', supplierPayload({ stateRegistration: '110.042.490.115' }));
    expect(wrong.statusCode).toBe(400);
    expect(body(wrong).error).toMatchObject({ code: 'PARTY_IE_INVALID', details: { uf: 'SP', reason: 'IE_DIGITO' } });
    expect(body(wrong).error?.message).toContain('SP');
    const noUf = await create(fixture, 'admin-1', supplierPayload({ stateRegistrationUf: undefined }));
    expect(errorCode(noUf.body)).toBe('PARTY_IE_INVALID');
    const exempt = await create(fixture, 'admin-1', supplierPayload({ stateRegistration: 'isento' }));
    expect(exempt.statusCode).toBe(201);
    expect(body(exempt).data.stateRegistration).toBe('ISENTO');
  });

  it('sem papel: 422 PARTY_ROLE_REQUIRED', async () => {
    const fixture = await buildFixture();
    const response = await create(fixture, 'admin-1', supplierPayload({ roles: [] }));
    expect(response.statusCode).toBe(422);
    expect(errorCode(response.body)).toBe('PARTY_ROLE_REQUIRED');
  });

  it('sem idempotencyKey (ou curta): 400 e nada gravado', async () => {
    const fixture = await buildFixture();
    expect((await create(fixture, 'admin-1', supplierPayload({ idempotencyKey: undefined }))).statusCode).toBe(400);
    expect((await create(fixture, 'admin-1', supplierPayload({ idempotencyKey: 'curta' }))).statusCode).toBe(400);
    expect((await fixture.store.repository.list(SCOPE, { page: 1, pageSize: 10 })).total).toBe(0);
  });

  it('documento repetido: 409 PARTY_DOCUMENT_DUPLICATE com existingId e existingName', async () => {
    const fixture = await buildFixture();
    const first = body(await create(fixture, 'admin-1', supplierPayload())).data;
    const second = await create(fixture, 'admin-1', supplierPayload({ name: 'Outro nome', roles: ['customer'] }));
    expect(second.statusCode).toBe(409);
    expect(body(second).error).toMatchObject({
      code: 'PARTY_DOCUMENT_DUPLICATE',
      details: { existingId: first.id, existingName: 'Distribuidora Alfa Ltda' },
    });
    expect(body(second).error?.message).toContain('CNPJ');
  });

  it('documento repetido de pessoa que quem cria não pode ver: 409 sem o nome nem o id dela', async () => {
    const fixture = await buildFixture();
    await create(fixture, COMPRADOR, supplierPayload());
    const response = await create(fixture, 'vendedor-1', supplierPayload({ roles: ['customer'] }));
    expect(response.statusCode).toBe(409);
    // F2-FIX2: genérico — não afirma que existe cadastro com este documento.
    expect(body(response).error?.code).toBe('PARTY_DOCUMENT_UNAVAILABLE');
    expect(body(response).error?.message).toBe(PARTY_DOCUMENT_UNAVAILABLE_MESSAGE);
    expect(body(response).error?.details).toEqual({});
  });

  it('a mesma idempotencyKey devolve o mesmo cadastro (sem segundo registro nem segunda auditoria)', async () => {
    const fixture = await buildFixture();
    const payload = supplierPayload();
    const first = await create(fixture, 'admin-1', payload);
    const second = await create(fixture, 'admin-1', payload);
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(body(second).data.id).toBe(body(first).data.id);
    expect((await fixture.store.repository.list(SCOPE, { page: 1, pageSize: 10 })).total).toBe(1);
    expect(fixture.context.auditTrail.rows.filter((row) => row.action === 'party.create')).toHaveLength(1);
  });

  it('cliques simultâneos com a mesma chave: um cadastro só', async () => {
    const fixture = await buildFixture();
    const payload = supplierPayload();
    const responses = await Promise.all(Array.from({ length: 5 }, () => create(fixture, 'admin-1', payload)));
    expect(new Set(responses.map((response) => response.statusCode))).toEqual(new Set([201]));
    expect(new Set(responses.map((response) => body(response).data.id)).size).toBe(1);
    expect((await fixture.store.repository.list(SCOPE, { page: 1, pageSize: 10 })).total).toBe(1);
  });

  it('a mesma chave de OUTRA pessoa não devolve o cadastro dela', async () => {
    const fixture = await buildFixture();
    const payload = supplierPayload();
    const mine = body(await create(fixture, 'admin-1', payload)).data;
    const other = await create(fixture, 'dono-1', { ...payload, document: CNPJ_ALFA, stateRegistration: undefined, stateRegistrationUf: undefined });
    expect(other.statusCode).toBe(201);
    expect(body(other).data.id).not.toBe(mine.id);
  });

  it('falha da auditoria desfaz o cadastro: 503 AUDIT_WRITE_FAILED e nada gravado', async () => {
    const failing: AuditSink = {
      record: async () => { throw new Error('trilha fora do ar'); },
      recordInTransaction: async () => { throw new Error('trilha fora do ar'); },
    };
    const fixture = await buildFixture({ audit: failing });
    const response = await create(fixture, 'admin-1', supplierPayload());
    expect(response.statusCode).toBe(503);
    expect(errorCode(response.body)).toBe('AUDIT_WRITE_FAILED');
    expect((await fixture.store.repository.list(SCOPE, { page: 1, pageSize: 10 })).total).toBe(0);
  });
});

describe('F2-B3: GET /api/parties (lista)', () => {
  it('role é obrigatório (400) e papel desconhecido também é 400', async () => {
    const fixture = await buildFixture();
    expect((await sendAs(fixture.app, 'admin-1', { method: 'GET', url: '/api/parties' })).statusCode).toBe(400);
    expect((await sendAs(fixture.app, 'admin-1', { method: 'GET', url: '/api/parties?role=amigo' })).statusCode).toBe(400);
  });

  it('lista por papel, com busca e página; fornecedor não aparece na lista de clientes', async () => {
    const fixture = await buildFixture();
    await create(fixture, 'admin-1', supplierPayload());
    await create(fixture, 'admin-1', customerPfPayload());
    const customers = body(await sendAs(fixture.app, 'admin-1', { method: 'GET', url: '/api/parties?role=customer' })).data;
    expect(customers.total).toBe(1);
    expect(customers.items?.map((item) => item.name)).toEqual(['João da Silva']);
    expect(customers).toMatchObject({ page: 1, pageSize: 20 });
    const search = body(await sendAs(fixture.app, 'admin-1', { method: 'GET', url: '/api/parties?role=supplier&q=alfa' })).data;
    expect(search.total).toBe(1);
    const carriers = body(await sendAs(fixture.app, 'admin-1', { method: 'GET', url: '/api/parties?role=carrier' })).data;
    expect(carriers.total).toBe(0);
  });

  it('CPF mascarado na lista para somente_leitura; inteiro para quem edita', async () => {
    const fixture = await buildFixture();
    await create(fixture, 'admin-1', customerPfPayload());
    const readOnly = body(await sendAs(fixture.app, 'leitura-1', { method: 'GET', url: '/api/parties?role=customer' })).data;
    expect(readOnly.items?.[0]?.document).toEqual({ kind: 'cpf', value: '***.456.789-**', masked: true });
    const editor = body(await sendAs(fixture.app, 'vendedor-1', { method: 'GET', url: '/api/parties?role=customer' })).data;
    expect(editor.items?.[0]?.document).toEqual({ kind: 'cpf', value: '12345678909' });
  });

  it('"só os seus": a lista traz só os cadastros do próprio usuário (e o total também)', async () => {
    const fixture = await buildFixture();
    await create(fixture, 'admin-1', customerPfPayload());
    await create(fixture, SO_OS_SEUS, customerPfPayload({ name: 'Maria Própria', document: '529.982.247-25' }));
    const list = body(await sendAs(fixture.app, SO_OS_SEUS, { method: 'GET', url: '/api/parties?role=customer' })).data;
    expect(list.total).toBe(1);
    expect(list.items?.map((item) => item.name)).toEqual(['Maria Própria']);
  });
});

describe('F2-B3: GET /api/parties/:id e by-document', () => {
  it('lê a pessoa; inexistente ou de id inválido: 404 PARTY_NOT_FOUND', async () => {
    const fixture = await buildFixture();
    const created = body(await create(fixture, 'admin-1', supplierPayload())).data;
    const read = await sendAs(fixture.app, 'admin-1', { method: 'GET', url: `/api/parties/${created.id}` });
    expect(read.statusCode).toBe(200);
    expect(body(read).data).toMatchObject({ id: created.id, name: 'Distribuidora Alfa Ltda' });
    const missing = await sendAs(fixture.app, 'admin-1', { method: 'GET', url: '/api/parties/44444444-4444-4444-8444-444444444444' });
    expect(missing.statusCode).toBe(404);
    expect(errorCode(missing.body)).toBe('PARTY_NOT_FOUND');
    expect((await sendAs(fixture.app, 'admin-1', { method: 'GET', url: '/api/parties/nao-e-uuid' })).statusCode).toBe(404);
  });

  it('vendedor não vê fornecedor (403); comprador só de fornecedores vê', async () => {
    const fixture = await buildFixture();
    const created = body(await create(fixture, COMPRADOR, supplierPayload())).data;
    const seller = await sendAs(fixture.app, 'vendedor-1', { method: 'GET', url: `/api/parties/${created.id}` });
    expect(seller.statusCode).toBe(403);
    expect(errorCode(seller.body)).toBe('ACCESS_ACTION_DENIED');
    expect((await sendAs(fixture.app, COMPRADOR, { method: 'GET', url: `/api/parties/${created.id}` })).statusCode).toBe(200);
  });

  it('by-document devolve só { id, name, roles }; com máscara também; inválido 400; ausente 404', async () => {
    const fixture = await buildFixture();
    const created = body(await create(fixture, 'admin-1', supplierPayload())).data;
    const found = await sendAs(fixture.app, 'admin-1', { method: 'GET', url: `/api/parties/by-document/${encodeURIComponent(CNPJ)}` });
    expect(found.statusCode).toBe(200);
    expect(body(found).data).toEqual({ id: created.id, name: 'Distribuidora Alfa Ltda', roles: ['supplier'] });
    const plain = await sendAs(fixture.app, 'admin-1', { method: 'GET', url: '/api/parties/by-document/11222333000181' });
    expect(body(plain).data.id).toBe(created.id);
    const invalid = await sendAs(fixture.app, 'admin-1', { method: 'GET', url: '/api/parties/by-document/12345' });
    expect(invalid.statusCode).toBe(400);
    expect(errorCode(invalid.body)).toBe('PARTY_DOCUMENT_INVALID');
    const absent = await sendAs(fixture.app, 'admin-1', { method: 'GET', url: '/api/parties/by-document/52998224725' });
    expect(absent.statusCode).toBe(404);
  });

  it('by-document de pessoa que quem pergunta não pode ver: 404 (não revela que existe)', async () => {
    const fixture = await buildFixture();
    await create(fixture, COMPRADOR, supplierPayload());
    const response = await sendAs(fixture.app, 'vendedor-1', { method: 'GET', url: '/api/parties/by-document/11222333000181' });
    expect(response.statusCode).toBe(404);
  });
});

describe('F2-B3: PATCH, papéis e DELETE', () => {
  it('PATCH altera e grava party.update com o antes e o depois', async () => {
    const fixture = await buildFixture();
    const created = body(await create(fixture, 'admin-1', supplierPayload())).data;
    const response = await sendAs(fixture.app, 'admin-1', { method: 'PATCH', url: `/api/parties/${created.id}`, payload: { tradeName: 'Alfa', paymentTermsDays: 30 } });
    expect(response.statusCode).toBe(200);
    expect(body(response).data).toMatchObject({ tradeName: 'Alfa', paymentTermsDays: 30 });
    const update = fixture.context.auditTrail.rows.find((row) => row.action === 'party.update');
    expect(update).toMatchObject({ recordId: created.id });
    expect(update?.changes).toMatchObject({ tradeName: [null, 'Alfa'], paymentTermsDays: [null, 30] });
  });

  it('vendedor não edita pessoa que também é fornecedor: 403 ACCESS_ACTION_DENIED e nada muda', async () => {
    const fixture = await buildFixture();
    const created = body(await create(fixture, 'admin-1', customerPfPayload({ roles: ['customer', 'supplier'] }))).data;
    const response = await sendAs(fixture.app, 'vendedor-1', { method: 'PATCH', url: `/api/parties/${created.id}`, payload: { name: 'Trocado' } });
    expect(response.statusCode).toBe(403);
    expect(errorCode(response.body)).toBe('ACCESS_ACTION_DENIED');
    expect((await fixture.store.repository.get(SCOPE, String(created.id)))?.name).toBe('João da Silva');
  });

  it('PATCH que dá papel novo exige edit no recurso dele; tirar todos os papéis é 422', async () => {
    const fixture = await buildFixture();
    const created = body(await create(fixture, 'vendedor-1', customerPfPayload())).data;
    const gain = await sendAs(fixture.app, 'vendedor-1', { method: 'PATCH', url: `/api/parties/${created.id}`, payload: { roles: ['customer', 'supplier'] } });
    expect(gain.statusCode).toBe(403);
    const none = await sendAs(fixture.app, 'admin-1', { method: 'PATCH', url: `/api/parties/${created.id}`, payload: { roles: [] } });
    expect(none.statusCode).toBe(422);
    expect(errorCode(none.body)).toBe('PARTY_ROLE_REQUIRED');
  });

  it('PATCH com documento de outra pessoa: 409 PARTY_DOCUMENT_DUPLICATE', async () => {
    const fixture = await buildFixture();
    const first = body(await create(fixture, 'admin-1', supplierPayload())).data;
    const second = body(await create(fixture, 'admin-1', supplierPayload({ document: CNPJ_ALFA, stateRegistration: undefined, stateRegistrationUf: undefined }))).data;
    const response = await sendAs(fixture.app, 'admin-1', { method: 'PATCH', url: `/api/parties/${second.id}`, payload: { document: CNPJ } });
    expect(response.statusCode).toBe(409);
    expect(body(response).error?.details).toMatchObject({ existingId: first.id });
  });

  it('POST /roles acrescenta e tira papéis com party.roles; vendedor não acrescenta fornecedor', async () => {
    const fixture = await buildFixture();
    const created = body(await create(fixture, 'admin-1', customerPfPayload())).data;
    const added = await sendAs(fixture.app, 'admin-1', { method: 'POST', url: `/api/parties/${created.id}/roles`, payload: { add: ['supplier', 'carrier'] } });
    expect(added.statusCode).toBe(200);
    expect(body(added).data.roles).toEqual(['customer', 'supplier', 'carrier']);
    const removed = await sendAs(fixture.app, 'admin-1', { method: 'POST', url: `/api/parties/${created.id}/roles`, payload: { remove: ['customer'] } });
    expect(body(removed).data.roles).toEqual(['supplier', 'carrier']);
    expect(fixture.context.auditTrail.rows.filter((row) => row.action === 'party.roles')).toHaveLength(2);
    const lonely = body(await create(fixture, 'vendedor-1', customerPfPayload({ document: '529.982.247-25', name: 'Outra' }))).data;
    const denied = await sendAs(fixture.app, 'vendedor-1', { method: 'POST', url: `/api/parties/${lonely.id}/roles`, payload: { add: ['supplier'] } });
    expect(denied.statusCode).toBe(403);
    const empty = await sendAs(fixture.app, 'admin-1', { method: 'POST', url: `/api/parties/${created.id}/roles`, payload: { remove: ['supplier', 'carrier'] } });
    expect(empty.statusCode).toBe(422);
    expect(errorCode(empty.body)).toBe('PARTY_ROLE_REQUIRED');
    const nothing = await sendAs(fixture.app, 'admin-1', { method: 'POST', url: `/api/parties/${created.id}/roles`, payload: {} });
    expect(nothing.statusCode).toBe(400);
  });

  it('DELETE: 204, some da lista e grava party.delete', async () => {
    const fixture = await buildFixture();
    const created = body(await create(fixture, 'admin-1', supplierPayload())).data;
    const response = await sendAs(fixture.app, 'admin-1', { method: 'DELETE', url: `/api/parties/${created.id}` });
    expect(response.statusCode).toBe(204);
    expect((await fixture.store.repository.get(SCOPE, String(created.id)))).toBeNull();
    expect(fixture.context.auditTrail.rows.filter((row) => row.action === 'party.delete')).toHaveLength(1);
  });

  it('DELETE de pessoa com vendas: 409 PARTY_IN_USE com a orientação de inativar', async () => {
    const fixture = await buildFixture();
    const created = body(await create(fixture, 'admin-1', supplierPayload())).data;
    fixture.store.repository.setReferenced(SCOPE, String(created.id));
    const response = await sendAs(fixture.app, 'admin-1', { method: 'DELETE', url: `/api/parties/${created.id}` });
    expect(response.statusCode).toBe(409);
    expect(body(response).error).toMatchObject({ code: 'PARTY_IN_USE', message: 'Esta pessoa tem vendas. Inative em vez de excluir.' });
    expect(await fixture.store.repository.get(SCOPE, String(created.id))).not.toBeNull();
  });

  it('DELETE sem delete no perfil (financeiro): 403', async () => {
    const fixture = await buildFixture();
    const created = body(await create(fixture, 'admin-1', customerPfPayload())).data;
    const response = await sendAs(fixture.app, 'financeiro-1', { method: 'DELETE', url: `/api/parties/${created.id}` });
    expect(response.statusCode).toBe(403);
  });
});

describe('F2-B3: inventário de acesso das rotas de pessoas', () => {
  it('toda rota registrada de /api/parties tem decisão no fragmento f2-pessoas (e nenhuma sobra)', async () => {
    const fixture = await buildFixture();
    const registered = [...new Set(fixture.app.routePolicyInventory
      // F2-B5 (/credit-checks), F2-C8 (/:id/summary), F2-FIX7 (/:id/receivables) e F3-E7 (/:id/dunning-prefs), a LGPD (/:id/personal-data, /:id/anonymize) e os processos da pessoa (/:id/legal-holds) têm fragmentos próprios (f2-credito, f2-relatorios-vendas, f2-recebiveis-pessoa, f3-regua, f2-lgpd-titular).
      .filter((route) => route.path.startsWith('/api/parties') && !route.path.includes('/credit-checks') && !route.path.endsWith('/:id/summary') && !route.path.endsWith('/:id/personal-data') && !route.path.endsWith('/:id/anonymize') && !route.path.endsWith('/:id/legal-holds') && !route.path.endsWith('/:id/receivables') && !route.path.endsWith('/:id/dunning-prefs') && route.method !== 'HEAD')
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(Object.keys(partiesRouteAccess.routes).sort());
    expect(partiesRouteAccess.name).toBe('f2-pessoas');
    // O fragmento está aplicado no inventário final, com as mesmas decisões, e não repete rota da base.
    for (const [route, decision] of Object.entries(partiesRouteAccess.routes)) {
      expect(ROUTE_ACCESS_INVENTORY[route as keyof typeof ROUTE_ACCESS_INVENTORY]).toEqual(decision);
    }
    expect(ROUTE_ACCESS_FRAGMENTS).toContain(partiesRouteAccess);
  });

  it('processos da pessoa: ver e registrar é só de quem decide os pedidos do titular', async () => {
    const { app } = await buildFixture();
    for (const route of ['GET /api/parties/:id/legal-holds', 'POST /api/parties/:id/legal-holds'] as const) {
      expect(app.routePolicyInventory.map(({ method, path }) => `${method} ${path}`)).toContain(route);
      expect(ROUTE_ACCESS_INVENTORY[route]).toMatchObject({ kind: 'profile', checks: [['privacy_requests', 'approve']], probe: 'deny' });
    }
  });

  it('perfil vazio: toda rota de pessoas nega com 403 ACCESS_* (ou 404 nas que dependem do registro)', async () => {
    const fixture = await buildFixture({ profiles: { 'admin-1': EMPTY_ACCESS } });
    const problems: string[] = [];
    for (const [route, decision] of Object.entries(partiesRouteAccess.routes)) {
      if (decision.kind !== 'profile') { problems.push(`${route} sem perfil`); continue; }
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const url = path.replace(/:([A-Za-z]+)/gu, '44444444-4444-4444-8444-444444444444');
      const response = await sendAs(fixture.app, 'admin-1', { method, url, ...(method === 'GET' || method === 'DELETE' ? {} : { payload: {} }) });
      const code = errorCode(response.body) ?? '';
      const denied = response.statusCode === 403 && code.startsWith('ACCESS_');
      if (decision.probe === 'deny' && !denied) problems.push(`${route} → ${response.statusCode} ${code}`);
      if (decision.probe === 'record' && !denied && response.statusCode !== 404) problems.push(`${route} → ${response.statusCode} ${code}`);
    }
    expect(problems).toEqual([]);
  });
});


/*
 * F2-FIX2 (auditoria DeepSeek da onda 2): o CPF mascarado (`***.456.789-**`) não pode ser confirmado
 * por outro caminho — busca `?q=`, by-document ou a mensagem do 409.
 */
describe('F2-FIX2: CPF mascarado não vira oráculo', () => {
  // Vê todos os clientes, mas cria e edita só os seus: o CPF dos alheios sai mascarado.
  const MISTO = 'financeiro-1';
  const MIXED_PROFILES: Record<string, EffectiveAccess> = {
    ...PROFILES,
    [MISTO]: grants([['customers', ['view']], ['customers', ['create', 'edit'], true]]),
  };

  async function search(fixture: Fixture, actor: string, role: string, q: string) {
    const response = await sendAs(fixture.app, actor, { method: 'GET', url: `/api/parties?role=${role}&q=${encodeURIComponent(q)}` });
    expect(response.statusCode, response.body).toBe(200);
    return body(response).data;
  }

  it('quem vê o CPF mascarado não acha a pessoa pelo CPF inteiro (com ou sem máscara); nome e e-mail continuam achando', async () => {
    const fixture = await buildFixture();
    await create(fixture, 'admin-1', customerPfPayload());
    for (const q of ['12345678909', CPF]) {
      expect((await search(fixture, 'leitura-1', 'customer', q)).total, q).toBe(0);
      expect((await search(fixture, 'vendedor-1', 'customer', q)).total, q).toBe(1);
    }
    expect((await search(fixture, 'leitura-1', 'customer', 'silva')).total).toBe(1);
    expect((await search(fixture, 'leitura-1', 'customer', 'joao@exemplo')).total).toBe(1);
  });

  it('CNPJ (não é dado pessoal, nunca mascarado) continua pesquisável por quem só vê', async () => {
    const fixture = await buildFixture();
    await create(fixture, 'admin-1', supplierPayload());
    expect((await search(fixture, 'leitura-1', 'supplier', '11222333000181')).total).toBe(1);
    expect((await search(fixture, 'leitura-1', 'supplier', CNPJ)).total).toBe(1);
  });

  it('perfil que vê todos e edita só os seus: o CPF do próprio cadastro casa, o do alheio não', async () => {
    const fixture = await buildFixture({ profiles: MIXED_PROFILES });
    await create(fixture, 'admin-1', customerPfPayload());
    const own = await create(fixture, MISTO, customerPfPayload({ name: 'Maria Própria', document: '529.982.247-25' }));
    expect(own.statusCode, own.body).toBe(201);
    expect((await search(fixture, MISTO, 'customer', '12345678909')).total).toBe(0);
    const mine = await search(fixture, MISTO, 'customer', '52998224725');
    expect(mine.items?.map((item) => item.name)).toEqual(['Maria Própria']);
    expect((await search(fixture, MISTO, 'customer', 'silva')).total).toBe(1);
  });

  it('by-document com o CPF de pessoa cujo CPF sai mascarado para quem pergunta: 404 (igual ao inexistente)', async () => {
    const fixture = await buildFixture();
    await create(fixture, 'admin-1', customerPfPayload());
    const masked = await sendAs(fixture.app, 'leitura-1', { method: 'GET', url: '/api/parties/by-document/12345678909' });
    expect(masked.statusCode).toBe(404);
    expect(errorCode(masked.body)).toBe('PARTY_NOT_FOUND');
    expect((await sendAs(fixture.app, 'vendedor-1', { method: 'GET', url: '/api/parties/by-document/12345678909' })).statusCode).toBe(200);
  });

  it('409 de CPF de pessoa que quem cria vê só mascarada: genérico PARTY_DOCUMENT_UNAVAILABLE, sem id, nome nem "já existe"', async () => {
    const fixture = await buildFixture({ profiles: MIXED_PROFILES });
    await create(fixture, 'admin-1', customerPfPayload());
    const response = await create(fixture, MISTO, customerPfPayload({ name: 'Outro João' }));
    expect(response.statusCode).toBe(409);
    expect(body(response).error).toMatchObject({ code: 'PARTY_DOCUMENT_UNAVAILABLE', message: PARTY_DOCUMENT_UNAVAILABLE_MESSAGE, details: {} });
    // Quem edita a pessoa continua recebendo o atalho "Abrir cadastro?".
    const editor = await create(fixture, 'vendedor-1', customerPfPayload({ name: 'Outro João' }));
    expect(body(editor).error?.code).toBe('PARTY_DOCUMENT_DUPLICATE');
  });
});
