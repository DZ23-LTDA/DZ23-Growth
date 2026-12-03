import { createHash, randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { InMemoryBankConnectionsRepository, openFinanceWebhookPathToken } from '../api/src/banking/connections/index.js';
import { OPEN_FINANCE_SIGNATURE_HEADER, PolpBankingAdapter, SimulatorBankingAdapter, signOpenFinanceWebhook } from '../api/src/banking/open-finance/index.js';
import { InMemoryStatementsRepository } from '../api/src/banking/statements/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { InMemoryWebhookEventsRepository } from '../api/src/integrations/webhook-events/index.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerOpenFinanceWebhookRoutes } from '../api/src/plugins/open-finance-webhook.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';

import type { FastifyInstance } from 'fastify';
import type { AuditSink } from '../api/src/audit-trail/index.js';
import type { BankingProvider } from '../api/src/banking/open-finance/index.js';

/*
 * F3-D3: aviso do agregador de Open Finance (POST /api/webhooks/open-finance/:token), sem rede:
 *   - token do caminho errado → 404 e nada gravado; assinatura com um byte trocado → 400, nada gravado;
 *   - evento válido só AGENDA a sincronização (nada do corpo vira dado) e fecha o evento com a empresa;
 *   - evento repetido → 200 sem efeito (um evento, uma auditoria); item desconhecido → "ignorado";
 *   - Polp (sem assinatura, Ruling D2/K1): exige o token; o aviso traz só a conta → acha a conexão
 *     pela conta ligada; o id do evento é o HKDF do sha256 do corpo;
 *   - falha no processamento → evento "falhou" e a retentativa do provedor (mesmo corpo) é aceita;
 *   - sem provedor → 503; corpo acima de 256 KB → 413.
 */
const tenant = 'tenant-d3w';
const scopeA = { tenantId: tenant, companyId: 'company-a' };
const NOW = new Date('2027-01-31T15:00:00.000Z');
const WEBHOOK_SECRET = 'segredo-de-aviso-de-teste-com-tamanho';
const TOKEN = openFinanceWebhookPathToken(WEBHOOK_SECRET);
const ACCOUNT_A = '11111111-1111-4111-8111-111111111111';

const simulatorAdapter = new SimulatorBankingAdapter({ baseUrl: 'http://127.0.0.1:4620', clientId: 'id', clientSecret: 'segredo', webhookSecret: WEBHOOK_SECRET, now: () => NOW });
const polpAdapter = new PolpBankingAdapter({ network: 'public', clientId: '0b5f7d4e-1c1a-4e5b-9d0e-3f0f6c1b2a10', clientSecret: 'segredo-polp', now: () => NOW, fetch: async () => { throw new Error('rede proibida no teste'); } });

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

async function buildFixture(options: { provider?: BankingProvider | null; audit?: AuditSink; webhookSecret?: string | null; webhookNow?: () => Date } = {}) {
  const provider = options.provider === undefined ? simulatorAdapter : options.provider;
  const repository = new InMemoryBankConnectionsRepository({ now: () => NOW, accounts: [{ scope: scopeA, id: ACCOUNT_A, active: true }] });
  const webhookEvents = new InMemoryWebhookEventsRepository(options.webhookNow ? { now: options.webhookNow } : {});
  const auditStore = new InMemoryAuditTrailStore();
  const app = Fastify();
  apps.push(app);
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorate('access', new AccessService(new InMemoryAccessRepository()));
  app.decorate('config', ConfigService.fromEnv(validEnv()));
  await registerErrorHandlerPlugin(app);
  await registerOpenFinanceWebhookRoutes(app, {
    repository,
    statementsRepository: new InMemoryStatementsRepository(),
    provider,
    stateSecret: 'segredo-do-state-de-teste-com-mais-de-32-caracteres',
    redirectUrl: 'http://127.0.0.1:5173/dashboard/bancos/retorno',
    audit: options.audit ?? new AuditTrailService({ repository: auditStore, nodeEnv: 'test' }),
    now: () => NOW,
    webhookEvents,
    webhookSecret: options.webhookSecret === undefined ? WEBHOOK_SECRET : options.webhookSecret,
  });
  await app.ready();

  /** Conexão ativa da empresa A (item e, opcionalmente, uma conta ligada). */
  const connect = async (providerId: 'simulador' | 'polp', itemId: string, linkedAccount?: string) => {
    const id = randomUUID();
    await repository.transaction(scopeA, async (tx) => {
      await repository.insertPending(tx, scopeA, { id, provider: providerId, institutionId: null, connectNonceSha256: 'a'.repeat(64), connectExpiresAt: NOW.toISOString(), createdBy: 'user-dono' });
      await repository.update(tx, scopeA, id, { status: 'ativa', providerItemId: itemId, consentGrantedAt: NOW.toISOString(), consentGrantedBy: 'user-dono', connectNonceSha256: null,
        providerAccounts: linkedAccount ? [{ providerAccountId: linkedAccount, bankCode: null, bankName: 'Banco', branch: null, number: null, kind: 'corrente' }] : [] }, 'user-dono');
      if (linkedAccount) await repository.insertLink(tx, scopeA, { connectionId: id, providerAccountId: linkedAccount, bankAccountId: ACCOUNT_A }, 'user-dono');
    });
    return id;
  };
  const find = (id: string) => repository.transaction(scopeA, (tx) => repository.find(tx, scopeA, id));
  return { app, repository, webhookEvents, auditStore, connect, find };
}

function simulatorBody(input: { id?: string; type?: string; itemId: string; accountId?: string | null }): Buffer {
  return Buffer.from(JSON.stringify({ id: input.id ?? 'ev-1', type: input.type ?? 'transactions.created', item_id: input.itemId, account_id: input.accountId ?? null, occurred_at: NOW.toISOString() }));
}

async function post(app: FastifyInstance, body: Buffer, options: { token?: string; signature?: string | null } = {}) {
  const signature = options.signature === undefined ? signOpenFinanceWebhook(WEBHOOK_SECRET, body, Math.floor(NOW.getTime() / 1000)) : options.signature;
  const response = await app.inject({
    method: 'POST',
    url: `/api/webhooks/open-finance/${options.token ?? TOKEN}`,
    headers: { 'content-type': 'application/json', ...(signature ? { [OPEN_FINANCE_SIGNATURE_HEADER]: signature } : {}) },
    payload: body,
  });
  return { status: response.statusCode, body: (response.body ? response.json() : {}) as { data: any; error: { code: string; message: string } | null } }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste
}

describe('F3-D3: aviso do Open Finance', () => {
  it('token errado no caminho → 404 e nada gravado; assinatura com um byte trocado → 400 sem detalhe e nada gravado', async () => {
    const { app, webhookEvents, connect, find } = await buildFixture();
    const connectionId = await connect('simulador', 'sim-item-1');
    const body = simulatorBody({ itemId: 'sim-item-1' });
    const wrongToken = await post(app, body, { token: `${TOKEN.slice(0, -1)}${TOKEN.endsWith('A') ? 'B' : 'A'}` });
    expect(wrongToken.status).toBe(404);
    const tampered = Buffer.from(body);
    tampered[tampered.length - 3] = tampered[tampered.length - 3]! ^ 1;
    const signature = signOpenFinanceWebhook(WEBHOOK_SECRET, body, Math.floor(NOW.getTime() / 1000));
    const badSignature = await post(app, tampered, { signature });
    expect(badSignature.status).toBe(400);
    expect(badSignature.body.error).toMatchObject({ code: 'BANKING_WEBHOOK_SIGNATURE_INVALID', message: 'Aviso recusado.' });
    expect((await post(app, body, { signature: null })).status).toBe(400);
    expect(webhookEvents.events.size).toBe(0);
    expect((await find(connectionId))?.syncRequestedAt).toBeNull();
  });

  it('aviso válido: só agenda a sincronização, audita como sistema e fecha o evento na empresa; repetido → 200 sem efeito', async () => {
    const { app, webhookEvents, auditStore, connect, find } = await buildFixture();
    const connectionId = await connect('simulador', 'sim-item-1');
    const body = simulatorBody({ itemId: 'sim-item-1' });
    const first = await post(app, body);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.data).toEqual({ received: true, duplicate: false, connections: 1 });
    expect(await find(connectionId)).toMatchObject({ syncRequestedAt: NOW.toISOString() });
    const second = await post(app, body);
    expect(second.body.data).toEqual({ received: true, duplicate: true });
    expect([...webhookEvents.events.values()]).toEqual([expect.objectContaining({ provider: 'open_finance_simulador', eventId: 'ev-1', status: 'processado', attempts: 1, scope: scopeA })]);
    const audited = auditStore.rows.filter((event) => event.action === 'bank.connection_sync_requested');
    expect(audited).toHaveLength(1);
    expect(audited[0]).toMatchObject({ actorKind: 'system', companyId: scopeA.companyId });
  });

  it('item desconhecido → 200, evento "ignorado"; consentimento vencendo → aviso guardado na conexão', async () => {
    const { app, webhookEvents, connect, find } = await buildFixture();
    const connectionId = await connect('simulador', 'sim-item-1');
    expect((await post(app, simulatorBody({ id: 'ev-x', itemId: 'outro-item' }))).body.data).toMatchObject({ connections: 0 });
    expect(webhookEvents.events.get('open_finance_simulador\u0000ev-x')).toMatchObject({ status: 'ignorado', errorCode: 'BANK_CONNECTION_UNKNOWN', scope: null });
    expect((await post(app, simulatorBody({ id: 'ev-exp', type: 'item.consent_expiring', itemId: 'sim-item-1' }))).status).toBe(200);
    expect(await find(connectionId)).toMatchObject({ consentExpiringNotifiedAt: NOW.toISOString() });
  });

  it('Polp (sem assinatura): token obrigatório; aviso de transações traz só a conta → acha a conexão pela conta ligada; mesmo corpo = mesmo evento', async () => {
    const { app, webhookEvents, connect, find } = await buildFixture({ provider: polpAdapter });
    const account = '7d0c4a39-3d6f-4f0e-9a8b-1c2d3e4f5a6b';
    const connectionId = await connect('polp', 'a1b2c3d4-0000-4000-8000-000000000001', account);
    const body = Buffer.from(JSON.stringify({ event: 'accounts.transactions', resource: 'accounts', resource_id: account, query_parameters: 'fromCreatedAt=2027-01-30T00:00:00Z&toCreatedAt=2027-01-31T00:00:00Z' }));
    expect((await post(app, body, { signature: null, token: 'token-errado' })).status).toBe(404);
    const first = await post(app, body, { signature: null });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.data).toMatchObject({ connections: 1, duplicate: false });
    expect(await find(connectionId)).toMatchObject({ syncRequestedAt: NOW.toISOString() });
    expect((await post(app, body, { signature: null })).body.data).toMatchObject({ duplicate: true });
    expect([...webhookEvents.events.values()].map((event) => event.provider)).toEqual(['open_finance_polp']);
    expect((await post(app, Buffer.from('{"event":"x"}'), { signature: null })).status).toBe(400);
  });

  it('falha no processamento → evento "falhou" (503 da auditoria); a retentativa com o mesmo corpo é aceita e processa', async () => {
    let broken = true;
    const store = new InMemoryAuditTrailStore();
    const real = new AuditTrailService({ repository: store, nodeEnv: 'test' });
    const flaky: AuditSink = {
      record: async (request, event) => { if (broken) throw new Error('trilha fora do ar'); await real.record(request, event); },
      recordInTransaction: async (request, event, tx) => { if (broken) throw new Error('trilha fora do ar'); await real.recordInTransaction!(request, event, tx); },
    };
    const { app, webhookEvents, connect, find } = await buildFixture({ audit: flaky });
    const connectionId = await connect('simulador', 'sim-item-1');
    const body = simulatorBody({ itemId: 'sim-item-1', id: 'ev-retry' });
    const failed = await post(app, body);
    expect(failed.status).toBe(503);
    expect(webhookEvents.events.get('open_finance_simulador\u0000ev-retry')).toMatchObject({ status: 'falhou', errorCode: 'AUDIT_WRITE_FAILED' });
    expect((await find(connectionId))?.syncRequestedAt).toBeNull();
    broken = false;
    const retried = await post(app, body);
    expect(retried.status).toBe(200);
    expect(retried.body.data).toMatchObject({ duplicate: false, connections: 1 });
    expect(webhookEvents.events.get('open_finance_simulador\u0000ev-retry')).toMatchObject({ status: 'processado', attempts: 2 });
  });

  it('FIX2: evento preso em "recebido" (o processo caiu entre gravar e fechar) → a repetição do aviso depois de 15 min reprocessa; antes, não', async () => {
    let clock = NOW;
    const { app, webhookEvents, connect, find } = await buildFixture({ webhookNow: () => clock });
    const connectionId = await connect('simulador', 'sim-item-1');
    const body = simulatorBody({ itemId: 'sim-item-1', id: 'ev-preso' });
    // Gravou o evento e caiu antes de processar e fechar.
    expect(await webhookEvents.record('open_finance_simulador', 'ev-preso', createHash('sha256').update(body).digest('hex'))).toEqual({ inserted: true });
    clock = new Date(NOW.getTime() + 10 * 60_000);
    expect((await post(app, body)).body.data).toEqual({ received: true, duplicate: true });
    expect((await find(connectionId))?.syncRequestedAt).toBeNull();
    clock = new Date(NOW.getTime() + 16 * 60_000);
    // Outro corpo com o mesmo id não reabre.
    const other = simulatorBody({ itemId: 'sim-item-2', id: 'ev-preso' });
    expect((await post(app, other)).body.data).toEqual({ received: true, duplicate: true });
    const retried = await post(app, body);
    expect(retried.status).toBe(200);
    expect(retried.body.data).toEqual({ received: true, duplicate: false, connections: 1 });
    expect(await find(connectionId)).toMatchObject({ syncRequestedAt: NOW.toISOString() });
    expect(webhookEvents.events.get('open_finance_simulador\u0000ev-preso')).toMatchObject({ status: 'processado', attempts: 2 });
    // Reaberto agora: a repetição logo em seguida é repetida de novo (sem efeito).
    expect((await post(app, body)).body.data).toEqual({ received: true, duplicate: true });
  });

  it('sem provedor (ou sem segredo do aviso) → 503 BANKING_NOT_CONFIGURED; corpo acima de 256 KB → 413', async () => {
    const none = await buildFixture({ provider: null });
    const response = await post(none.app, simulatorBody({ itemId: 'x' }));
    expect(response.status).toBe(503);
    expect(response.body.error?.code).toBe('BANKING_NOT_CONFIGURED');
    const noSecret = await buildFixture({ provider: polpAdapter, webhookSecret: null });
    expect((await post(noSecret.app, simulatorBody({ itemId: 'x' }))).status).toBe(503);
    const { app } = await buildFixture();
    expect((await post(app, Buffer.alloc(256 * 1024 + 10, 0x20))).status).toBe(413);
  });
});
