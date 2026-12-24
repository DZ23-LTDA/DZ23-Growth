import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import {
  AUDIT_CSV_BOM,
  AUDIT_CSV_HEADER,
  AuditViewAccess,
  auditCsvCell,
  auditCsvLine,
  decodeAuditCursor,
  encodeAuditCursor,
} from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { createAuditTrailService, registerAuditTrailRoutes } from '../api/src/plugins/audit-trail.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { validEnv } from './helpers/env.js';
import { AccessService } from '../api/src/access-control/access.service.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type {
  AuditTrailCursor,
  AuditTrailFilters,
  AuditTrailInsertRow,
  AuditTrailListedEvent,
  AuditTrailQueryRepository,
  AuditTrailRepository,
  AuditTrailScope,
} from '../api/src/audit-trail/index.js';
import '../api/src/plugins/auth.js';

/*
 * F1-D2: consulta (GET /api/audit) e exportação CSV (GET /api/audit/export.csv) da trilha.
 * Aqui sem banco: repositório em memória com a mesma ordem (occurred_at desc, id desc) e o mesmo
 * cursor do Postgres. O SQL de verdade (filtros, cursor com microssegundos, isolamento por
 * empresa e perfil gravado no banco) está em audit-trail-endpoint.integration.test.ts.
 */

const tenant = 'tenant-d2';
const companyA = 'company-a';
const companyB = 'company-b';

type TestActor = { id: string; tenantRole: string; companyRole: string; companyId: string };

const actors: Record<string, TestActor> = {
  vendedor: { id: 'user-vendedor', tenantRole: 'sales', companyRole: 'sales', companyId: companyA },
  contador: { id: 'user-contador', tenantRole: 'accountant', companyRole: 'accountant', companyId: companyA },
  contadorB: { id: 'user-contador-b', tenantRole: 'accountant', companyRole: 'accountant', companyId: companyB },
  dono: { id: 'user-dono', tenantRole: 'tenant_owner', companyRole: 'company_owner', companyId: companyA },
  financeiro: { id: 'user-financeiro', tenantRole: 'financial', companyRole: 'financial', companyId: companyA },
};

/** Mesmo contrato do Postgres: escopo obrigatório, filtros, ordem desc e cursor estrito. */
class MemoryAuditStore implements AuditTrailRepository, AuditTrailQueryRepository {
  readonly events: AuditTrailListedEvent[] = [];
  readonly listCalls: Array<{ scope: AuditTrailScope; filters: AuditTrailFilters; after: AuditTrailCursor | null; limit: number }> = [];
  private clock = Date.parse('2026-11-01T12:00:00.000Z');

  async insert(row: AuditTrailInsertRow): Promise<void> {
    this.add(row, new Date(this.clock));
  }

  add(row: AuditTrailInsertRow, occurredAt: Date, microseconds = '000'): AuditTrailListedEvent {
    const precise = `${occurredAt.toISOString().slice(0, 23)}${microseconds}Z`;
    const event: AuditTrailListedEvent = { ...row, id: randomUUID(), occurredAt, cursor: { occurredAt: precise, id: '' } };
    event.cursor.id = event.id;
    this.events.push(event);
    return event;
  }

  async listByRecord(): Promise<never[]> { return []; }

  async list(scope: AuditTrailScope, filters: AuditTrailFilters, after: AuditTrailCursor | null, limit: number) {
    this.listCalls.push({ scope, filters, after, limit });
    return this.events
      .filter((event) => event.tenantId === scope.tenantId && event.companyId === scope.companyId)
      .filter((event) => !filters.from || event.occurredAt >= filters.from)
      .filter((event) => !filters.to || event.occurredAt < filters.to)
      .filter((event) => !filters.actorId || event.actorId === filters.actorId)
      .filter((event) => !filters.resource || event.resource === filters.resource)
      .filter((event) => !filters.recordId || event.recordId === filters.recordId)
      .sort(compareDesc)
      .filter((event) => !after || compareDesc(event, { cursor: after }) > 0)
      .slice(0, limit);
  }
}

function compareDesc(left: { cursor: AuditTrailCursor }, right: { cursor: AuditTrailCursor }): number {
  if (left.cursor.occurredAt !== right.cursor.occurredAt) return left.cursor.occurredAt < right.cursor.occurredAt ? 1 : -1;
  if (left.cursor.id === right.cursor.id) return 0;
  return left.cursor.id < right.cursor.id ? 1 : -1;
}

function row(overrides: Partial<AuditTrailInsertRow> = {}): AuditTrailInsertRow {
  return {
    tenantId: tenant,
    companyId: companyA,
    actorId: 'user-dono',
    actorKind: 'user',
    action: 'record.update',
    resource: 'customers',
    recordId: 'cust-1',
    summary: 'Cliente atualizado',
    changes: null,
    requestId: 'req-1',
    ipHash: 'a'.repeat(64),
    ...overrides,
  };
}

/** F1-C3: sem perfil gravado (o acesso cai no perfil pronto do papel, do código). */
const emptyAccess = () => new InMemoryAccessRepository();

const config = ConfigService.fromEnv(validEnv());

async function buildAuditApp(store: MemoryAuditStore, options: { access?: InMemoryAccessRepository; now?: () => Date } = {}): Promise<FastifyInstance> {
  const app = Fastify();
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.addHook('onRequest', async (request) => {
    const name = request.headers['x-test-actor'];
    const actor = typeof name === 'string' ? actors[name] : undefined;
    if (!actor) return;
    request.authenticated = true;
    request.actor = {
      id: actor.id, role: actor.companyRole, tenantId: tenant, companyId: actor.companyId, companyIds: [actor.companyId],
    } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: actor.id,
      tenantId: tenant,
      companyId: actor.companyId,
      tenantMembership: { tenantId: tenant, actorId: actor.id, role: actor.tenantRole, status: 'active' },
      tenantRole: actor.tenantRole,
      companyRole: actor.companyRole,
      status: 'active',
      allowedCompanyIds: [actor.companyId],
      roles: [actor.tenantRole, actor.companyRole],
    } as FastifyRequest['membershipContext'];
  });
  await registerErrorHandlerPlugin(app);
  await registerAuditTrailRoutes(app, config, {
    repository: store,
    queryRepository: store,
    accessService: new AccessService(options.access ?? emptyAccess()),
    ...(options.now ? { now: options.now } : {}),
  });
  await app.ready();
  return app;
}

type JsonItem = { id: string; summary: string } & Record<string, unknown>;
type JsonBody = { data: { items: JsonItem[]; nextCursor: string | null }; error: { code: string } };

async function getJson(app: FastifyInstance, actor: string | null, url: string) {
  const response = await app.inject({ method: 'GET', url, headers: actor ? { 'x-test-actor': actor } : {} });
  return { status: response.statusCode, body: response.json() as JsonBody };
}

describe('CSV da auditoria (F1-D2)', () => {
  it('cabeçalho fixo com ; e BOM UTF-8', () => {
    expect(AUDIT_CSV_BOM).toBe(String.fromCharCode(0xfeff));
    expect(AUDIT_CSV_HEADER).toBe('data_hora;usuario;tipo_ator;acao;recurso;registro;resumo;ip_hash;requisicao;feito_pela_ia;conexao');
  });

  it('campo com ;, aspas ou quebra de linha sai entre aspas, com aspas dobradas', () => {
    expect(auditCsvCell('Cliente; Loja')).toBe('"Cliente; Loja"');
    expect(auditCsvCell('Disse "oi"')).toBe('"Disse ""oi"""');
    expect(auditCsvCell('linha1\nlinha2')).toBe('"linha1\nlinha2"');
    expect(auditCsvCell('simples')).toBe('simples');
    expect(auditCsvCell(null)).toBe('');
  });

  it('injeção de fórmula: célula que começa com = + - @ tabulação ou CR ganha aspa simples na frente', () => {
    expect(auditCsvCell('=HYPERLINK("http://x","clique")')).toBe('"\'=HYPERLINK(""http://x"",""clique"")"');
    expect(auditCsvCell('+1+1')).toBe("'+1+1");
    expect(auditCsvCell('-2+3')).toBe("'-2+3");
    expect(auditCsvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(auditCsvCell('\t=1')).toBe("'\t=1");
    expect(auditCsvCell('\r=1')).toBe('"\'\r=1"');
    expect(auditCsvCell('=1;2')).toBe('"\'=1;2"');
    // Só o primeiro caractere conta: no meio do texto não é fórmula.
    expect(auditCsvCell('Valor = 10')).toBe('Valor = 10');
  });

  it('linha na ordem do cabeçalho, com toda célula protegida (inclusive usuário e registro)', () => {
    const line = auditCsvLine({
      occurredAt: '2026-11-30T12:00:00.123456Z', actorId: '=cmd', actorKind: 'user', action: 'record.update',
      resource: 'customers', recordId: '@id', summary: 'Resumo; com ponto e vírgula', ipHash: 'f'.repeat(64), requestId: '-req',
    });
    expect(line).toBe(`2026-11-30T12:00:00.123456Z;'=cmd;user;record.update;customers;'@id;"Resumo; com ponto e vírgula";${'f'.repeat(64)};'-req;;`);
    // SEG-K3-4: o nome do cliente é escolhido por quem conecta; também não vira fórmula.
    expect(auditCsvLine({
      occurredAt: '2026-11-30T12:00:00.123456Z', actorId: 'ana', actorKind: 'user', action: 'record.create', resource: 'customers', recordId: 'c1',
      summary: 'ok', ipHash: null, requestId: null, via: { clientName: '=IA;x', connectionId: 'conexao-1' },
    })).toBe('2026-11-30T12:00:00.123456Z;ana;user;record.create;customers;c1;ok;;;"\'=IA;x";conexao-1');
  });

  it('cursor: ida e volta; cursor adulterado é recusado', () => {
    const cursor = { occurredAt: '2026-11-30T12:00:00.123456Z', id: randomUUID() };
    expect(decodeAuditCursor(encodeAuditCursor(cursor))).toEqual(cursor);
    expect(() => decodeAuditCursor('nao-e-cursor')).toThrow(expect.objectContaining({ code: 'AUDIT_CURSOR_INVALID', statusCode: 400 }));
    const forged = Buffer.from(JSON.stringify(["2026-11-30'; DROP TABLE x", 'id'])).toString('base64url');
    expect(() => decodeAuditCursor(forged)).toThrow(expect.objectContaining({ code: 'AUDIT_CURSOR_INVALID' }));
  });
});

describe('permissão audit.view (F1-D2)', () => {
  it('sem login: 401', async () => {
    const app = await buildAuditApp(new MemoryAuditStore());
    expect((await getJson(app, null, '/api/audit')).status).toBe(401);
    await app.close();
  });

  it('vendedor: 403 na consulta e na exportação, e nada é registrado como exportação', async () => {
    const store = new MemoryAuditStore();
    const app = await buildAuditApp(store);
    const list = await getJson(app, 'vendedor', '/api/audit');
    expect(list.status).toBe(403);
    expect(list.body.error.code).toBe('ACCESS_ACTION_DENIED');
    const exported = await app.inject({ method: 'GET', url: '/api/audit/export.csv', headers: { 'x-test-actor': 'vendedor' } });
    expect(exported.statusCode).toBe(403);
    expect(store.events.filter((event) => event.action === 'audit.export')).toEqual([]);
    expect(store.listCalls).toEqual([]);
    await app.close();
  });

  it('contador (perfil pronto) e dono: 200', async () => {
    const store = new MemoryAuditStore();
    store.add(row(), new Date('2026-11-02T10:00:00Z'));
    const app = await buildAuditApp(store);
    expect((await getJson(app, 'contador', '/api/audit')).status).toBe(200);
    expect((await getJson(app, 'dono', '/api/audit')).status).toBe(200);
    await app.close();
  });

  it('perfil gravado manda: contador com perfil sem audit.view leva 403; vendedor com perfil que tem audit.view leva 200', async () => {
    // F1-C3: o perfil gravado vem do repositório de perfis (o mesmo do AccessService).
    const access = new InMemoryAccessRepository();
    const scope = { tenantId: tenant, companyId: companyA };
    const semAuditoria = access.addProfile(scope, { name: 'Contador sem auditoria', grants: [{ resource: 'customers', actions: ['view'], ownOnly: false }] });
    const comAuditoria = access.addProfile(scope, { name: 'Vendas com auditoria', grants: [{ resource: 'audit', actions: ['view'], ownOnly: false }] });
    access.addMember(scope, { userId: 'user-contador', companyRole: 'accountant', accessProfileId: semAuditoria });
    access.addMember(scope, { userId: 'user-vendedor', companyRole: 'sales', accessProfileId: comAuditoria });
    const app = await buildAuditApp(new MemoryAuditStore(), { access });
    expect((await getJson(app, 'contador', '/api/audit')).status).toBe(403);
    expect((await getJson(app, 'vendedor', '/api/audit')).status).toBe(200);
    await app.close();
  });

  it('AuditViewAccess: dono/administrador ativo do inquilino passa sem consultar perfil; papel desconhecido nega', async () => {
    const repository = new InMemoryAccessRepository();
    const access = new AuditViewAccess(new AccessService(repository));
    const scope = { tenantId: tenant, companyId: companyA };
    const request = (tenantRole: string, companyRole: string | undefined, tenantStatus = 'active') => ({
      authenticated: true,
      actor: { id: `u-${tenantRole}`, role: tenantRole, tenantId: tenant, companyId: companyA, companyIds: [companyA] },
      membershipContext: {
        actorId: `u-${tenantRole}`, tenantId: tenant, companyId: companyA, tenantRole, companyRole,
        tenantMembership: { tenantId: tenant, actorId: `u-${tenantRole}`, role: tenantRole, status: tenantStatus },
        status: 'active', allowedCompanyIds: [companyA], roles: [tenantRole],
      },
    }) as unknown as FastifyRequest;
    expect(await access.canView(request('tenant_owner', undefined), scope)).toBe(true);
    expect(repository.calls.filter((call) => call.startsWith('findMemberProfile'))).toEqual([]);
    // Vínculo de inquilino suspenso não vale: cai no perfil/papel da empresa (aqui, nenhum).
    expect(await access.canView(request('tenant_owner', undefined, 'suspended'), scope)).toBe(false);
    expect(await access.canView(request('platform_owner', 'platform_owner'), scope)).toBe(false);
    // Escopo diferente do da sessão: nega (nunca lê outra empresa pelo parâmetro).
    expect(await access.canView(request('tenant_owner', undefined), { tenantId: tenant, companyId: companyB })).toBe(false);
  });
});

describe('GET /api/audit (F1-D2)', () => {
  it('filtros combinados: período, usuário, recurso e registro', async () => {
    const store = new MemoryAuditStore();
    store.add(row({ actorId: 'ana', resource: 'customers', recordId: 'c1', summary: 'alvo' }), new Date('2026-11-10T15:00:00Z'));
    store.add(row({ actorId: 'ana', resource: 'customers', recordId: 'c2' }), new Date('2026-11-10T15:00:00Z'));
    store.add(row({ actorId: 'bia', resource: 'customers', recordId: 'c1' }), new Date('2026-11-10T15:00:00Z'));
    store.add(row({ actorId: 'ana', resource: 'products', recordId: 'c1' }), new Date('2026-11-10T15:00:00Z'));
    store.add(row({ actorId: 'ana', resource: 'customers', recordId: 'c1' }), new Date('2026-11-12T15:00:00Z'));
    store.add(row({ actorId: 'ana', resource: 'customers', recordId: 'c1' }), new Date('2026-11-09T02:59:59Z'));
    const app = await buildAuditApp(store);
    const result = await getJson(app, 'contador', '/api/audit?from=2026-11-09&to=2026-11-11&actorId=ana&resource=customers&recordId=c1');
    expect(result.status).toBe(200);
    expect(result.body.data.items.map((item: { summary: string }) => item.summary)).toEqual(['alvo']);
    expect(result.body.data.nextCursor).toBeNull();
    // Data sem hora é dia inteiro no horário de Brasília: de 09/11 00:00 (-03:00) até 12/11 00:00 (-03:00), exclusivo.
    expect(store.listCalls[0]!.filters).toMatchObject({
      from: new Date('2026-11-09T03:00:00.000Z'), to: new Date('2026-11-12T03:00:00.000Z'), actorId: 'ana', resource: 'customers', recordId: 'c1',
    });
    expect(store.listCalls[0]!.scope).toEqual({ tenantId: tenant, companyId: companyA });
    await app.close();
  });

  it('item não expõe inquilino nem empresa e traz data com microssegundos', async () => {
    const store = new MemoryAuditStore();
    store.add(row({ changes: { valor: [100, 120] } }), new Date('2026-11-10T15:00:00.123Z'), '456');
    const app = await buildAuditApp(store);
    const { body } = await getJson(app, 'contador', '/api/audit');
    expect(body.data.items[0]).toEqual({
      // F1-D3: + actorName (sem `app.users` neste app de teste, fica null).
      id: expect.any(String), occurredAt: '2026-11-10T15:00:00.123456Z', actorId: 'user-dono', actorName: null, actorKind: 'user',
      action: 'record.update', resource: 'customers', recordId: 'cust-1', summary: 'Cliente atualizado',
      changes: { valor: [100, 120] }, restricted: false, requestId: 'req-1', ipHash: 'a'.repeat(64),
    });
    await app.close();
  });

  it('SEG-K3-4: o que uma IA fez vem com a conexão, na lista e no CSV; actorId continua sendo a pessoa', async () => {
    const store = new MemoryAuditStore();
    const via = { connectionId: '00000000-0000-4000-8000-0000000000c1', clientName: 'Assistente SINTETICO', functionKey: 'vendas.criar', operationId: '00000000-0000-4000-8000-0000000000a1' };
    store.add(row({ via }), new Date('2026-11-10T15:00:00.123Z'));
    store.add(row({}), new Date('2026-11-09T15:00:00.123Z'));
    const app = await buildAuditApp(store);
    const { body } = await getJson(app, 'contador', '/api/audit');
    expect(body.data.items.map((item: { actorId: string; via?: unknown }) => [item.actorId, item.via])).toEqual([['user-dono', via], ['user-dono', undefined]]);
    const csv = await app.inject({ method: 'GET', url: '/api/audit/export.csv?from=2026-11-01&to=2026-11-30', headers: { 'x-test-actor': 'contador' } });
    const lines = csv.body.trimEnd().split('\r\n').slice(1).filter((line) => !line.includes(';audit.export;'));
    expect(lines.map((line) => line.split(';').slice(-2))).toEqual(expect.arrayContaining([[via.clientName, via.connectionId], ['', '']]));
    await app.close();
  });

  it('cursor: 250 eventos (muitos no mesmo instante) em páginas de 100, sem repetição nem buraco', async () => {
    const store = new MemoryAuditStore();
    const base = Date.parse('2026-11-20T12:00:00.000Z');
    for (let index = 0; index < 250; index += 1) {
      store.add(row({ summary: `evento ${index}` }), new Date(base + Math.floor(index / 7)), String(index % 3).padStart(3, '0'));
    }
    const app = await buildAuditApp(store);
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = cursor ? `?limit=100&cursor=${encodeURIComponent(cursor)}` : '?limit=100';
      const { status, body } = await getJson(app, 'contador', `/api/audit${query}`);
      expect(status).toBe(200);
      seen.push(...body.data.items.map((item: { id: string }) => item.id));
      cursor = body.data.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(250);
    expect(new Set(seen).size).toBe(250);
    expect(seen).toEqual([...store.events].sort(compareDesc).map((event) => event.id));
    await app.close();
  });

  it('página exatamente cheia no fim: nextCursor só quando há mais', async () => {
    const store = new MemoryAuditStore();
    for (let index = 0; index < 100; index += 1) store.add(row(), new Date(Date.parse('2026-11-20T12:00:00Z') + index));
    const app = await buildAuditApp(store);
    const { body } = await getJson(app, 'contador', '/api/audit?limit=100');
    expect(body.data.items).toHaveLength(100);
    expect(body.data.nextCursor).toBeNull();
    await app.close();
  });

  it.each([
    ['limit=101', 'AUDIT_FILTER_INVALID'],
    ['limit=0', 'AUDIT_FILTER_INVALID'],
    ['limit=abc', 'AUDIT_FILTER_INVALID'],
    ['from=ontem', 'AUDIT_FILTER_INVALID'],
    ['from=2026-02-30', 'AUDIT_FILTER_INVALID'],
    ['from=2026-11-10&to=2026-11-01', 'AUDIT_FILTER_INVALID'],
    ['resource=Clientes%20!', 'AUDIT_FILTER_INVALID'],
    ['cursor=xyz', 'AUDIT_CURSOR_INVALID'],
  ])('parâmetro inválido (%s): 400 %s, sem consultar o banco', async (query, code) => {
    const store = new MemoryAuditStore();
    const app = await buildAuditApp(store);
    const result = await getJson(app, 'contador', `/api/audit?${query}`);
    expect(result.status).toBe(400);
    expect(result.body.error.code).toBe(code);
    expect(store.listCalls).toEqual([]);
    await app.close();
  });

  it('isolamento: a consulta só lê a empresa da sessão (contador da B não vê a A, e vice-versa)', async () => {
    const store = new MemoryAuditStore();
    store.add(row({ companyId: companyA, summary: 'segredo da A' }), new Date('2026-11-10T15:00:00Z'));
    store.add(row({ companyId: companyB, summary: 'segredo da B' }), new Date('2026-11-10T15:00:00Z'));
    const app = await buildAuditApp(store);
    const a = await getJson(app, 'contador', '/api/audit?companyId=company-b&tenantId=outro');
    const b = await getJson(app, 'contadorB', '/api/audit');
    expect(a.body.data.items.map((item: { summary: string }) => item.summary)).toEqual(['segredo da A']);
    expect(b.body.data.items.map((item: { summary: string }) => item.summary)).toEqual(['segredo da B']);
    expect(store.listCalls.map((call) => call.scope.companyId)).toEqual([companyA, companyB]);
    await app.close();
  });
});

describe('GET /api/audit/export.csv (F1-D2)', () => {
  const now = () => new Date('2026-11-30T15:00:00.000Z');

  it('CSV com BOM, cabeçalho, ; entre aspas, fórmula neutralizada e o evento audit.export gravado', async () => {
    const store = new MemoryAuditStore();
    store.add(row({ summary: 'Cliente; Loja Centro' }), new Date('2026-11-10T15:00:00Z'));
    store.add(row({ summary: '=HYPERLINK("http://mal","x")', actorId: '@hacker' }), new Date('2026-11-11T15:00:00Z'));
    store.add(row({ companyId: companyB, summary: 'segredo da B' }), new Date('2026-11-11T15:00:00Z'));
    const app = await buildAuditApp(store, { now });
    const response = await app.inject({
      method: 'GET', url: '/api/audit/export.csv?from=2026-11-01&to=2026-11-30', headers: { 'x-test-actor': 'contador' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(response.headers['content-disposition']).toBe('attachment; filename="auditoria-2026-11-01-a-2026-11-30.csv"');
    expect(response.headers['cache-control']).toBe('no-store');
    const body = response.rawPayload.toString('utf8');
    expect(body.startsWith(`${AUDIT_CSV_BOM}${AUDIT_CSV_HEADER}\r\n`)).toBe(true);
    const lines = body.slice(1).trimEnd().split('\r\n');
    // O audit.export é gravado ANTES das linhas; aqui o relógio da memória o põe dentro do período.
    expect(lines).toHaveLength(4);
    expect(lines[3]).toContain(';audit.export;audit;;Exportou a auditoria de 01/11/2026 a 30/11/2026;');
    expect(lines[1]).toContain(`;'@hacker;`);
    expect(lines[1]).toContain(`;"'=HYPERLINK(""http://mal"",""x"")";`);
    expect(lines[2]).toContain(';"Cliente; Loja Centro";');
    expect(body).not.toContain('segredo da B');

    const exportEvents = store.events.filter((event) => event.action === 'audit.export');
    expect(exportEvents).toHaveLength(1);
    expect(exportEvents[0]).toMatchObject({
      tenantId: tenant, companyId: companyA, actorId: 'user-contador', actorKind: 'contador', resource: 'audit', recordId: null,
    });
    expect(exportEvents[0]!.summary).toContain('01/11/2026');
    expect(exportEvents[0]!.summary).toContain('30/11/2026');
    expect(exportEvents[0]!.changes).toEqual({
      filtros: [null, { from: '2026-11-01T03:00:00.000Z', to: '2026-12-01T03:00:00.000Z' }],
    });
    await app.close();
  });

  it('exportação usa os mesmos filtros e não pagina pela query (cursor/limit são ignorados)', async () => {
    const store = new MemoryAuditStore();
    for (let index = 0; index < 1205; index += 1) store.add(row({ actorId: index % 2 ? 'ana' : 'bia' }), new Date(Date.parse('2026-11-20T12:00:00Z') + index));
    const app = await buildAuditApp(store, { now });
    const response = await app.inject({
      method: 'GET', url: '/api/audit/export.csv?actorId=ana&limit=5&cursor=lixo', headers: { 'x-test-actor': 'contador' },
    });
    expect(response.statusCode).toBe(200);
    const lines = response.rawPayload.toString('utf8').slice(1).trimEnd().split('\r\n');
    expect(lines).toHaveLength(1 + 602);
    expect(store.listCalls.every((call) => call.filters.actorId === 'ana')).toBe(true);
    await app.close();
  });

  it('sem período: últimos 366 dias até agora', async () => {
    const store = new MemoryAuditStore();
    const app = await buildAuditApp(store, { now });
    const response = await app.inject({ method: 'GET', url: '/api/audit/export.csv', headers: { 'x-test-actor': 'contador' } });
    expect(response.statusCode).toBe(200);
    expect(store.listCalls[0]!.filters.to).toEqual(new Date('2026-11-30T15:00:00.000Z'));
    expect(store.listCalls[0]!.filters.from).toEqual(new Date('2025-11-29T15:00:00.000Z'));
    await app.close();
  });

  it('período acima de 366 dias: 400 AUDIT_RANGE_TOO_LARGE, sem evento de exportação', async () => {
    const store = new MemoryAuditStore();
    const app = await buildAuditApp(store, { now });
    const okLeapYear = await app.inject({ method: 'GET', url: '/api/audit/export.csv?from=2024-01-01&to=2024-12-31', headers: { 'x-test-actor': 'contador' } });
    expect(okLeapYear.statusCode).toBe(200);
    const tooLarge = await app.inject({ method: 'GET', url: '/api/audit/export.csv?from=2024-01-01&to=2025-01-01', headers: { 'x-test-actor': 'contador' } });
    expect(tooLarge.statusCode).toBe(400);
    expect(tooLarge.json().error.code).toBe('AUDIT_RANGE_TOO_LARGE');
    const onlyFrom = await app.inject({ method: 'GET', url: '/api/audit/export.csv?from=2020-01-01', headers: { 'x-test-actor': 'contador' } });
    expect(onlyFrom.statusCode).toBe(400);
    expect(store.events.filter((event) => event.action === 'audit.export')).toHaveLength(1);
    await app.close();
  });

  it('HEAD não exporta: nem consulta nem evento audit.export', async () => {
    const store = new MemoryAuditStore();
    const app = await buildAuditApp(store, { now });
    const response = await app.inject({ method: 'HEAD', url: '/api/audit/export.csv', headers: { 'x-test-actor': 'contador' } });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(store.listCalls).toEqual([]);
    expect(store.events).toEqual([]);
    const denied = await app.inject({ method: 'HEAD', url: '/api/audit/export.csv', headers: { 'x-test-actor': 'vendedor' } });
    expect(denied.statusCode).toBe(403);
    await app.close();
  });

  it('falha ao gravar o evento de exportação: nada é exportado (falha fechada)', async () => {
    const store = new MemoryAuditStore();
    store.add(row({ summary: 'dado' }), new Date('2026-11-10T15:00:00Z'));
    store.insert = async () => { throw new Error('banco fora'); };
    const app = await buildAuditApp(store, { now });
    const response = await app.inject({ method: 'GET', url: '/api/audit/export.csv', headers: { 'x-test-actor': 'contador' } });
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain('dado');
    expect(store.listCalls).toEqual([]);
    await app.close();
  });
});

describe('registro do serviço (F1-D2)', () => {
  it('decora app.auditTrail com o AuditTrailService', async () => {
    const store = new MemoryAuditStore();
    const app = await buildAuditApp(store);
    expect(typeof app.auditTrail.record).toBe('function');
    await app.close();
  });

  it('produção sem AUDIT_IP_SALT (ou curto): recusa subir', () => {
    const store = new MemoryAuditStore();
    const production = (salt: string | undefined) => ({ env: { NODE_ENV: 'production', AUDIT_IP_SALT: salt } }) as unknown as ConfigService;
    expect(() => createAuditTrailService(production(undefined), store)).toThrow(/AUDIT_IP_SALT_REQUIRED/u);
    expect(() => createAuditTrailService(production('curto'), store)).toThrow(/AUDIT_IP_SALT_REQUIRED/u);
    expect(() => createAuditTrailService(production('x'.repeat(32)), store)).not.toThrow();
  });

  it('o hash do IP usa HMAC com o sal configurado', async () => {
    const { createHmac } = await import('node:crypto');
    const store = new MemoryAuditStore();
    const salt = 's'.repeat(40);
    const service = createAuditTrailService({ env: { NODE_ENV: 'test', AUDIT_IP_SALT: salt } } as unknown as ConfigService, store);
    const built = service.buildRow({
      id: 'r', ip: '203.0.113.9', authenticated: true,
      actor: { id: 'u', role: 'manager', tenantId: tenant, companyId: companyA, companyIds: [companyA] },
    } as unknown as FastifyRequest, { action: 'audit.export', resource: 'audit', summary: 'x' });
    expect(built.ipHash).toBe(createHmac('sha256', salt).update('203.0.113.9').digest('hex'));
  });
});

describe('F1-FIX5: a listagem da auditoria não vaza conteúdo de áreas que o perfil não vê', () => {
  function seed(store: MemoryAuditStore) {
    const at = (day: number) => new Date(`2026-11-${String(day).padStart(2, '0')}T15:00:00Z`);
    store.add(row({ actorId: 'user-vendedor', action: 'record.update', resource: 'deals', recordId: 'deal-1',
      summary: 'Editou uma oportunidade: Venda Secreta', changes: { amount: [1000, 90000], stage: ['proposta', 'ganha'] } }), at(10));
    store.add(row({ actorId: 'user-vendedor', action: 'record.create', resource: 'tasks', recordId: 'task-1',
      summary: 'Criou uma tarefa: Visitar concorrente', changes: { title: [null, 'Visitar concorrente'] } }), at(11));
    store.add(row({ actorId: 'user-dono', action: 'record.delete', resource: 'calendar', recordId: 'cal-1',
      summary: 'Excluiu um compromisso: Reunião sigilosa', changes: { title: ['Reunião sigilosa', null] } }), at(12));
    store.add(row({ actorId: 'user-dono', action: 'record.update', resource: 'finance', recordId: 'fin-1',
      summary: 'Editou um lançamento: Aluguel', changes: { amount: [100, 120] } }), at(13));
    store.add(row({ actorId: 'user-dono', action: 'record.update', resource: 'contacts', recordId: 'cli-1',
      summary: 'Editou um cliente: Maria', changes: { status: ['ativo', 'inativo'] } }), at(14));
    store.add(row({ actorId: 'user-dono', action: 'record.update', resource: 'automations', recordId: 'auto-1',
      summary: 'Editou uma automação: Cobrança', changes: { enabled: [false, true] } }), at(15));
    store.add(row({ actorId: 'user-dono', action: 'record.update', resource: 'contracts', recordId: 'ctr-1',
      summary: 'Editou um contrato: Contrato X', changes: { status: ['rascunho', 'assinado'] } }), at(16));
    store.add(row({ actorId: 'user-dono', action: 'algo.novo', resource: 'recurso_desconhecido', recordId: 'x-1',
      summary: 'Conteúdo de área desconhecida', changes: { campo: [1, 2] } }), at(17));
  }

  const restrictedResources = ['deals', 'tasks', 'calendar', 'automations', 'contracts', 'recurso_desconhecido'];

  it.each(['financeiro', 'contador'])('%s: sem changes nem resumo com conteúdo de vendas, tarefas, agenda, contratos e automações', async (actor) => {
    const store = new MemoryAuditStore();
    seed(store);
    const app = await buildAuditApp(store);
    const result = await getJson(app, actor, '/api/audit');
    expect(result.status).toBe(200);
    const items = result.body.data.items;
    expect(items).toHaveLength(8);
    const serialized = JSON.stringify(items);
    for (const secret of ['Venda Secreta', '90000', 'Visitar concorrente', 'Reunião sigilosa', 'Cobrança', 'Contrato X', 'assinado', 'área desconhecida']) {
      expect(serialized, secret).not.toContain(secret);
    }
    for (const item of items.filter((entry) => restrictedResources.includes(entry.resource as string))) {
      expect(item.changes, String(item.resource)).toBeNull();
      expect(item.restricted).toBe(true);
      expect(item.recordId).toBeNull();
      // Quem, quando, a ação e a área continuam: a auditoria mostra que houve a ação.
      expect(item.actorId).toBeTruthy();
      expect(item.occurredAt).toBeTruthy();
      expect(item.action).toBeTruthy();
    }
    const byResource = (resource: string) => items.find((entry) => entry.resource === resource)!;
    expect(byResource('deals').summary).toBe('Registro de Vendas alterado');
    expect(byResource('tasks').summary).toBe('Registro de Tarefas criado');
    expect(byResource('calendar').summary).toBe('Registro de Agenda excluído');
    expect(byResource('recurso_desconhecido').summary).toBe('Registro de outra área alterado');
    // O que o perfil VÊ (financeiro e clientes) segue completo.
    expect(byResource('finance')).toMatchObject({ summary: 'Editou um lançamento: Aluguel', changes: { amount: [100, 120] }, restricted: false });
    expect(byResource('contacts')).toMatchObject({ summary: 'Editou um cliente: Maria', changes: { status: ['ativo', 'inativo'] }, recordId: 'cli-1' });
    await app.close();
  });

  it('o dono recebe tudo', async () => {
    const store = new MemoryAuditStore();
    seed(store);
    const app = await buildAuditApp(store);
    const items = (await getJson(app, 'dono', '/api/audit')).body.data.items;
    expect(items.every((item) => item.restricted === false)).toBe(true);
    const deal = items.find((item) => item.resource === 'deals')!;
    expect(deal).toMatchObject({ summary: 'Editou uma oportunidade: Venda Secreta', changes: { amount: [1000, 90000] }, recordId: 'deal-1' });
    await app.close();
  });

  it('perfil com "só os seus" ou escopo de conta não recebe o conteúdo daquela área (falha fechada)', async () => {
    const store = new MemoryAuditStore();
    seed(store);
    const access = new InMemoryAccessRepository();
    const scope = { tenantId: tenant, companyId: companyA };
    const profile = access.addProfile(scope, {
      name: 'Auditor restrito',
      grants: [
        { resource: 'audit', actions: ['view'], ownOnly: false },
        { resource: 'sales', actions: ['view'], ownOnly: true },
        { resource: 'finance_receivables', actions: ['view'], ownOnly: false },
        { resource: 'finance_payables', actions: ['view'], ownOnly: false },
      ],
      scopes: { bankAccountIds: ['conta-1'], costCenterIds: 'all' },
    });
    access.addMember(scope, { userId: 'user-contador', companyRole: 'accountant', tenantRole: 'accountant', accessProfileId: profile });
    const app = await buildAuditApp(store, { access });
    const items = (await getJson(app, 'contador', '/api/audit')).body.data.items;
    expect(items.find((item) => item.resource === 'deals')).toMatchObject({ changes: null, restricted: true });
    expect(items.find((item) => item.resource === 'finance')).toMatchObject({ changes: null, restricted: true, summary: 'Registro de Financeiro alterado' });
    await app.close();
  });

  it('CSV: continua sem a coluna changes e o resumo de área que o perfil não vê sai genérico', async () => {
    const store = new MemoryAuditStore();
    seed(store);
    const app = await buildAuditApp(store, { now: () => new Date('2026-11-30T15:00:00.000Z') });
    const response = await app.inject({
      method: 'GET', url: '/api/audit/export.csv?from=2026-11-01&to=2026-11-30', headers: { 'x-test-actor': 'financeiro' },
    });
    expect(response.statusCode).toBe(200);
    const body = response.rawPayload.toString('utf8');
    expect(AUDIT_CSV_HEADER).not.toContain('changes');
    expect(AUDIT_CSV_HEADER).not.toContain('alteracoes');
    for (const secret of ['Venda Secreta', '90000', 'Visitar concorrente', 'Reunião sigilosa', 'Contrato X', 'deal-1', 'task-1']) {
      expect(body, secret).not.toContain(secret);
    }
    expect(body).toContain('Registro de Vendas alterado');
    expect(body).toContain('Editou um lançamento: Aluguel');
    await app.close();
  });
});
