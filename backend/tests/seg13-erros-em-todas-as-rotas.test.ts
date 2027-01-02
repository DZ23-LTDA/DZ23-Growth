import { randomUUID } from 'node:crypto';

import { decodeJwt, SignJWT } from 'jose';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';
import { buildApp } from '../api/src/app.js';
import { CompaniesService, CompanyPolicy, CompanyRepositoryFactory } from '../api/src/companies/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { MembershipRepositoryFactory, MembershipService } from '../api/src/membership/index.js';
import { DisconnectedObjectStorageClient, DisconnectedSignedUrlService, StorageService } from '../api/src/storage/index.js';
import { UserRepositoryFactory, UsersService } from '../api/src/users/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, accessTestToken } from './helpers/access-members.js';
import { TEST_AUDIT_IP_SALT, buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';

import type { FastifyInstance } from 'fastify';
import type { HttpMethod } from './helpers/access-members.js';

/*
 * SEG-13: erro provocado em TODA rota do sistema, com segredo e dado pessoal plantados no pedido e na falha do banco. Nenhum dos plantados, nem SQL,
 * nem pilha de chamadas sai na resposta de erro ou no log. As rotas vêm do inventário de acesso: rota nova entra sozinha. Dados inventados.
 */
const planted = {
  cpf: '529.982.247-25', cardNumber: '4111111111111111', email: 'vitima.plantada@banco.com.br', phone: '+5511987654321', pixKey: 'chave-pix-plantada@banco.com.br',
  password: 'Senha#Plantada2026', token: `eyJhbGciOi${'.'}eyJwbGFudGFkbyI6MX0${'.'}YXNzaW5hdHVyYS1wbGFudGFkYQ`, apiKey: ['sk', 'live', 'pL4nT4d0pL4nT4d0pL4nT4d0'].join('_'),
};
/** No log, o nome da tabela e "Failed query", sem a consulta, servem ao diagnóstico. */
const SQL = { resposta: /failed query|tabela_plantada|coluna_plantada|\bselect "/iu, log: /failed query:|coluna_plantada|\bselect "/iu };
const STACK = /\bat (?:async )?[\w.<>]+ \(|node_modules|\.ts:\d+:\d+/u;

/** O erro como o Drizzle e o driver do Postgres o entregam. */
const databaseFailure = () => Object.assign(
  new Error(`Failed query: select "coluna_plantada" from "tabela_plantada" where "cpf" = $1\nparams: ${Object.values(planted).join(',')}`, {
    cause: Object.assign(new Error(`duplicate key value violates unique constraint "tabela_plantada_key" ${planted.email}`), { code: '23505', table: 'tabela_plantada' }),
  }),
  { code: '23505', detail: `Key (email)=(${planted.email}) already exists.`, query: 'select "coluna_plantada" from "tabela_plantada"', params: Object.values(planted) },
);
const WHEN = '2026-07-02T00:00:00.000Z';
let failures = 0;
/** Um cliente que monta qualquer consulta, abre transação e falha quando ela roda. */
const brokenClient: unknown = new Proxy(() => undefined, {
  get(_target, name) {
    if (typeof name === 'symbol') return undefined;
    if (name === 'then') return (...settle: [never, never]) => { failures += 1; return Promise.reject(databaseFailure()).then(...settle); };
    if (name === 'catch' || name === 'finally') return (handler: never) => Promise.reject(databaseFailure())[name](handler);
    if (name === 'transaction') return async (work: (tx: unknown) => unknown) => work(brokenClient);
    return brokenClient;
  },
  apply: () => brokenClient,
});

type Sent = { route: string; status: number; body: string; log: string };

describe('SEG-13: erro em todas as rotas', () => {
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let app: FastifyInstance;
  let token: string;
  let lines: string[] = [];

  beforeAll(async () => {
    context = await buildTestApp({ LOG_LEVEL: 'trace', RATE_LIMIT_MAX: '1000000' }, accessTestMemberData());
    token = await accessTestToken('dono-1');
    app = context.app;
    listen(app);
  }, 120_000);
  afterAll(async () => { vi.restoreAllMocks(); await context?.close(); if (app !== context?.app) await app?.close(); });

  const listen = (target: FastifyInstance) => { (target.log as unknown as Record<symbol, unknown>)[pino.symbols.streamSym] = { write: (line: string) => { lines.push(line); } }; };
  const body = () => ({ ...planted, name: planted.email, nome: planted.cpf, items: [planted], data: planted, companyId: ACCESS_TEST_COMPANY, amountCents: planted.cardNumber, id: planted.cpf });

  async function send(route: string, input: { signedIn: boolean; params: string; payload?: unknown; raw?: string; token?: string; semBusca?: boolean }): Promise<Sent> {
    const [method, path] = route.split(' ') as [HttpMethod, string];
    lines = [];
    const query = new URLSearchParams(method === 'GET' ? { ...planted, limit: planted.cpf, from: planted.email } : { q: planted.email }).toString();
    const response = await app.inject({
      method, url: `${path.replace(/:\w+|\*/gu, encodeURIComponent(input.params))}${input.semBusca ? '' : `?${query}`}`, remoteAddress: '10.20.30.40',
      headers: {
        'idempotency-key': randomUUID(), 'x-plantado': planted.apiKey, cookie: `dz23_rt=${planted.token}`, ...(input.signedIn ? { authorization: `Bearer ${input.token ?? token}` } : { authorization: `Bearer ${planted.token}` }),
        ...(input.raw === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(method === 'GET' ? {} : { payload: (input.raw ?? input.payload ?? body()) as never }),
    });
    return { route, status: response.statusCode, body: response.body, log: lines.join('') };
  }
  /** O que vazou, com a rota e o nome do plantado: nunca o valor. */
  function leaks({ route, status, body: answer, log }: Sent): string[] {
    const found: string[] = [];
    for (const [where, text] of [['resposta', status >= 400 ? answer : ''], ['log', log]] as const) {
      for (const [name, value] of Object.entries(planted)) if (text.includes(value) || text.includes(encodeURIComponent(value))) found.push(`${route} ${status}: ${name} na ${where}`);
      if (SQL[where].test(text)) found.push(`${route} ${status}: SQL na ${where}`);
      // A pilha fica no log de falha interna, já filtrada; para quem chama, nunca.
      if (where === 'resposta' && STACK.test(text)) found.push(`${route} ${status}: pilha na ${where}`);
    }
    return found;
  }
  const routes = Object.keys(ROUTE_ACCESS_INVENTORY);
  async function sweep(input: Parameters<typeof send>[1]) {
    const sent: Sent[] = [];
    for (const route of routes) sent.push(await send(route, input));
    return { found: sent.flatMap(leaks), refused: sent.filter(({ status }) => status >= 400).length, internal: sent.filter(({ status }) => status >= 500).map(({ route, status }) => `${route} ${status}`) };
  }

  it('pedido com dado errado, com e sem sessão, e corpo quebrado', async () => {
    for (const input of [{ signedIn: false, params: planted.cpf }, { signedIn: true, params: planted.email }, { signedIn: true, params: randomUUID() }, { signedIn: true, params: randomUUID(), raw: `{"cpf":"${planted.cpf}",` }]) {
      const { found, refused } = await sweep(input);
      expect(refused).toBeGreaterThan(routes.length * 0.9);
      expect(found).toEqual([]);
    }
  }, 900_000);

  it('banco que falha no meio, com segredo, dado pessoal e SQL na mensagem', async () => {
    // As rotas com os repositórios de produção; só quem é a pessoa, a empresa e a assinatura ficam em memória, para a falha acontecer dentro da rota.
    const config = ConfigService.fromEnv(validEnv({ AUDIT_IP_SALT: TEST_AUDIT_IP_SALT, LOG_LEVEL: 'trace', RATE_LIMIT_MAX: '1000000' }));
    const database = new DatabaseService(config);
    const { usersFallbackData, membershipFallbackData } = accessTestMemberData();
    const membership = new MembershipService(new MembershipRepositoryFactory(config, database, { fallbackData: membershipFallbackData }));
    app = await buildApp(
      config, database, undefined, new StorageService(config, new DisconnectedObjectStorageClient(), new DisconnectedSignedUrlService()), undefined, undefined, undefined, undefined, undefined, undefined,
      new UsersService(new UserRepositoryFactory(config, database, { fallbackData: usersFallbackData })), membership,
      new CompaniesService(new CompanyRepositoryFactory(config, database, { fallbackData: { companies: [{ id: ACCESS_TEST_COMPANY, tenantId: ACCESS_TEST_TENANT, slug: 'empresa', name: 'Empresa', status: 'active', type: 'services_and_commerce', createdAt: WHEN, updatedAt: WHEN }] } }), new CompanyPolicy(), membership),
    );
    listen(app);
    vi.spyOn(app.billing.licenses, 'evaluateWriteAccess').mockResolvedValue({ allowed: true } as never);
    vi.spyOn(app.billing.features, 'requireModuleFeature').mockResolvedValue(undefined as never);
    vi.spyOn(DatabaseService.prototype, 'getClient').mockReturnValue(brokenClient as never);
    vi.spyOn(DatabaseService.prototype, 'health').mockImplementation(async () => ({ status: /api[\\/]src[\\/](?:users|membership|companies|access-control|billing)[\\/]/u.test(new Error('quem perguntou').stack ?? '') ? 'disconnected' : 'connected' }) as never);
    const { found, internal } = await sweep({ signedIn: true, params: randomUUID() });
    // Sem isto, uma montagem que parasse de chegar ao banco passaria calada.
    expect(failures).toBeGreaterThan(200);
    expect(internal.length).toBeGreaterThan(200);
    expect(found).toEqual([]);

    // As rotas de entrada, dinheiro e dado do titular com o pedido certo: a falha acontece depois de o corpo ser aceito.
    const [id, day, idempotencyKey] = [randomUUID(), '2027-01-05', randomUUID()];
    const item = { itemId: id, quantity: '1', unitPriceCents: 1000, description: planted.cpf };
    const session = { id, userId: 'dono-1', tenantId: ACCESS_TEST_TENANT, companyIds: [ACCESS_TEST_COMPANY], role: 'manager', status: 'active', refreshTokenVersion: 1, metadata: {}, expiresAt: '2099-01-01T00:00:00.000Z' };
    const critical: Array<[route: string, payload: unknown, open?: 'sem sessão']> = [
      ['POST /api/auth/login', { email: planted.email, password: planted.password }, 'sem sessão'],
      ['POST /api/auth/register', { email: planted.email, name: planted.cpf, password: planted.password }, 'sem sessão'],
      ['POST /api/auth/password/reset/request', { email: planted.email }, 'sem sessão'],
      ['POST /api/auth/password/reset/confirm', { token: 'a'.repeat(64), password: planted.password }, 'sem sessão'],
      ['POST /api/auth/refresh', { sessionId: id }, 'sem sessão'],
      ['POST /api/auth/passkeys/authentication/options', { email: planted.email }, 'sem sessão'],
      ['POST /api/auth/step-up/password', { currentPassword: planted.password }],
      ['POST /api/sales/documents', { kind: 'venda', partyId: id, issueDate: day, items: [item], notes: planted.cpf, idempotencyKey }],
      ['POST /api/sales/contracts', { idempotencyKey, partyId: id, items: [{ itemId: id, quantity: '1' }], billing: { frequency: 'mensal', dayOfMonth: 10, startDate: day, end: { mode: 'sem_fim' }, paymentMethod: 'boleto' } }],
      ['POST /api/parties', { kind: 'pf', idempotencyKey, roles: ['customer'], name: planted.email, email: planted.email }],
      ['GET /api/parties/:id', undefined],
      ['POST /api/finance/documents', { idempotencyKey, allocations: [{ categoryId: id, amountCents: 1000 }], direction: 'receber', partyId: id, description: planted.cpf, competenceDate: day, installments: [{ dueDate: day, amountCents: 1000 }] }],
      ['POST /api/finance/installments/:id/settle', { idempotencyKey, paidOn: day, bankAccountId: id, method: 'pix', principalCents: 1000 }],
      ['POST /api/crm/opportunities', { title: planted.cpf, contactName: planted.email, valueCents: 100 }],
      ['POST /api/privacy/erasure-requests', { partyId: id, reason: planted.cpf, confirm: true }],
      ['POST /api/service-orders', { idempotencyKey, customerPartyId: id, reportedIssue: planted.cpf }],
      ['POST /api/sofia/message', { message: planted.cpf, channelKey: 'web', contactId: id }],
    ];
    const sent: Sent[] = [];
    const calm: string[] = [];
    const attempt = async (route: string, input: Parameters<typeof send>[1]) => {
      const before = failures;
      const answer = await send(route, input);
      sent.push(answer);
      if (answer.status < 500 || failures === before) calm.push(`${route} ${answer.status} ${answer.body.slice(0, 200)}`);
    };
    for (const [route, payload, open] of critical) await attempt(route, { signedIn: open === undefined, params: id, payload, semBusca: true });
    // A troca de senha com a sessão aberta: a falha cai na primeira consulta da própria rota.
    vi.spyOn(app.sessions, 'validateSession').mockResolvedValue({ valid: true, session } as never);
    const signed = await new SignJWT({ ...decodeJwt(token), sessionId: id }).setProtectedHeader({ alg: 'HS256' }).sign(new TextEncoder().encode(config.get('JWT_SECRET')));
    await attempt('POST /api/auth/password/change', { signedIn: true, token: signed, params: id, semBusca: true, payload: { currentPassword: planted.password, newPassword: `${planted.password}#outra`, keepApiKeyIds: [] } });
    expect(calm).toEqual([]);
    expect(sent.flatMap(leaks)).toEqual([]);
  }, 900_000);
});
