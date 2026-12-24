import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { sendSignedWebhook, signWebhookBody } from '../api/src/developer/developer-webhook.delivery.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { DrizzleIntegrationConnectionRepository, IntegrationCredentialCrypto } from '../api/src/integration-connections/index.js';
import { PostgresWebhookDeliveryRepository, WEBHOOK_CREDENTIAL_KEY_ID, purgeWebhooks } from '../api/src/integration-events/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { createMarketplaceRuntime } from '../api/src/marketplaces/orders/order-sync.job.js';
import { SimulatorMarketplaceProvider } from '../api/src/marketplaces/providers/simulador/adapter.js';
import { createWebhookDispatcher } from '../api/src/scheduler/integrations-worker.runtime.js';
import { startMarketplacesSimulator } from '../scripts/simuladores/marketplaces-simulador.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { ChildProcess } from 'node:child_process';
import type { IncomingHttpHeaders, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { WebhookSender } from '../api/src/integration-events/index.js';
import type { LedgerSqlClient } from '../api/src/inventory/ledger/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F7-B5 no Postgres real (dz23_app, RLS forçado) e com o processo `integrations` de verdade. O destino é um servidor em 127.0.0.1: a exceção de
 * rede é injetada só aqui. Dados SINTETICOS. O banco é descartável (a trilha é só-inserção).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const schedulerUrl = process.env.RLS_SCHEDULER_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL', 'RLS_SCHEDULER_DATABASE_INTEGRATION_URL']);
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const upSql = readFileSync(new URL('20270101000600_f7_webhooks_saida.sql', scripts), 'utf8');
const downSql = readFileSync(new URL('down/20270101000600_f7_webhooks_saida.sql', scripts), 'utf8');
const LEFTOVERS = ['webhook_deliveries', 'webhook_outbound_events', 'webhook_endpoints', 'webhook_capture_state', 'marketplace_order_events', 'marketplace_orders', 'marketplace_item_mappings', 'marketplace_sync_cursors', 'marketplace_stores', 'sales_receivable_links', 'integration_connections', 'accounting_events',
  'subscriptions', 'billing_customers', 'company_memberships', 'tenant_memberships'];
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };
type Received = { path: string; body: { id: string; type: string; recordId: string; companyId: string }; raw: string; headers: IncomingHttpHeaders };

vi.setConfig({ testTimeout: 120_000, hookTimeout: 90_000 });

describeWithDatabase('F7-B5: webhooks de saída no Postgres real', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const databases: DatabaseService[] = [];
  const children: ChildProcess[] = [];
  const received: Received[] = [];
  let hang = false;
  let slowMs = 0;
  let server: Server;
  let port = 0;
  let A: EstoqueScope;
  let B: EstoqueScope;
  const owner = randomUUID();
  const env = (extra: NodeJS.ProcessEnv = {}) => validEnv({ DATABASE_URL: appUrl, DATABASE_SCHEDULER_URL: schedulerUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '30000', ...extra });
  const config = ConfigService.fromEnv(env());
  const crypto = new IntegrationCredentialCrypto({ secret: config.get('JWT_SECRET'), keyId: WEBHOOK_CREDENTIAL_KEY_ID });

  async function rows<T>(scope: EstoqueScope, text: string, params: unknown[] = []): Promise<T[]> {
    await adminCompanyScope(admin, scope);
    return (await admin.query(text, params)).rows as T[];
  }
  const local: WebhookSender = (input) => sendSignedWebhook({ ...input, network: { protocols: ['http:'], isAllowed: (address) => address === '127.0.0.1', resolve: async () => [{ address: '127.0.0.1', family: 4 }] } });
  const dispatcher = (index = 0, send: WebhookSender = local) => createWebhookDispatcher(config, databases[index]!, quiet, { send });
  const repository = (index = 0) => new PostgresWebhookDeliveryRepository({ database: databases[index]!, auditRequest: { id: 'teste', ip: undefined, authenticated: false }, audit: new AuditTrailService({ repository: new DrizzleAuditTrailRepository(databases[index]!), nodeEnv: 'test' }) });
  const round = async (scope: EstoqueScope, target = dispatcher()) => { await target.runCompany(scope); await target.settled(); };

  /** O destino como a tela gravava antes da F7: sem `subscribedAt` nem responsável, com o segredo cifrado no registro. */
  async function destination(scope: EstoqueScope, path: string, extra: Record<string, unknown> = {}, createdBy = owner): Promise<{ id: string; secret: string }> {
    const id = randomUUID();
    const secret = `whsec_SINTETICO_${id}`;
    const secretDigest = `digest-${id}`;
    await rows(scope, "INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by) VALUES ($1, $2, $3, 'modules', $4, $5)", [id, scope.tenantId, scope.companyId, JSON.stringify({
      recordType: 'developer_webhook', name: 'Destino SINTETICO', url: `http://destino.exemplo:${port}/${path}`, events: ['sale.confirmed'], active: true, environment: 'production', timeoutMs: 5_000, secretDigest,
      secretCredential: crypto.encrypt(secret, { ...scope, providerId: 'developer-webhook', connectionId: secretDigest }), ...extra }), createdBy]);
    // O destino antigo vale desde a importação: importa já.
    await repository().destinations(scope, new Date(Date.now() - 60_000));
    return { id, secret };
  }
  const SALE = "INSERT INTO public.audit_trail (tenant_id, company_id, actor_id, actor_kind, action, resource, record_id, summary) VALUES ($1, $2, 'teste', 'user', 'sales.sale.confirm', 'sales_documents', $3, 'Pessoa SINTETICA comprou R$ 987,65')";
  const sale = async (scope: EstoqueScope) => { const id = randomUUID(); await rows(scope, SALE, [scope.tenantId, scope.companyId, id]); return id; };
  const got = (path: string) => received.filter((item) => item.path === `/${path}`);

  /** O processo de verdade, com a mesma montagem de `integrations.main.ts`; só o envio aponta para 127.0.0.1. */
  function worker(args: string[], extra: NodeJS.ProcessEnv = {}) {
    const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
    const code = `import { runIntegrationsWorker } from ${url('../api/src/scheduler/integrations-worker.runtime.ts')};
      import { sendSignedWebhook } from ${url('../api/src/developer/developer-webhook.delivery.ts')};
      process.stdin.once('data', () => process.emit('SIGTERM')); // no Windows, o sinal vindo de fora mata na hora
      const network = { protocols: ['http:'], isAllowed: (address) => address === '127.0.0.1', resolve: async () => [{ address: '127.0.0.1', family: 4 }] };
      process.exit(await runIntegrationsWorker(${JSON.stringify(args)}, { webhookLoopMs: 300, send: (input) => sendSignedWebhook({ ...input, network }) }));`;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { cwd: fileURLToPath(new URL('..', import.meta.url)), env: { ...process.env, ...env(extra) }, stdio: ['pipe', 'pipe', 'pipe'] });
    children.push(child);
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
    const exit = new Promise<number | null>((done) => { child.on('exit', (status) => done(status)); });
    return { child, exit, output: () => output, stop: () => child.stdin.write('parar\n') };
  }

  beforeAll(async () => {
    await admin.connect();
    for (let i = 0; i < 2; i += 1) databases.push(new DatabaseService(config));
    server = createServer((request, response) => {
      let raw = '';
      request.on('data', (chunk: Buffer) => { raw += chunk.toString('utf8'); });
      request.on('end', () => {
        received.push({ path: request.url ?? '', raw, body: JSON.parse(raw) as Received['body'], headers: request.headers });
        if (!hang) setTimeout(() => response.end('ok'), slowMs);
      });
    });
    await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
    port = (server.address() as AddressInfo).port;
    await admin.query("INSERT INTO public.users (id, email, name, status) VALUES ($1, $2, 'Dona SINTETICA', 'active')", [owner, `f7b5-${owner}@exemplo.test`]);
    await admin.query("INSERT INTO public.plans (id, code, name, status) SELECT gen_random_uuid(), 'business', 'Avançado', 'active' WHERE NOT EXISTS (SELECT 1 FROM public.plans WHERE code = 'business')");
    await admin.query("INSERT INTO public.plan_features (id, plan_id, feature_key, enabled) SELECT gen_random_uuid(), p.id, 'api.public', true FROM public.plans p WHERE p.code = 'business' AND NOT EXISTS (SELECT 1 FROM public.plan_features f WHERE f.plan_id = p.id AND f.feature_key = 'api.public')");
  });
  beforeEach(async () => {
    hang = false;
    slowMs = 0;
    received.length = 0;
    [A, B] = (await createTenantWithCompanies(admin, 'f7-b5', 2)).scopes as [EstoqueScope, EstoqueScope];
    await rows(A, "INSERT INTO public.tenant_memberships (id, tenant_id, user_id, role, status) VALUES (gen_random_uuid(), $1, $2, 'operator', 'active')", [A.tenantId, owner]);
    for (const scope of [A, B]) {
      const customer = randomUUID();
      await rows(scope, "INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES (gen_random_uuid(), $1, $2, $3, 'company_owner', 'active')", [scope.tenantId, scope.companyId, owner]);
      await rows(scope, "INSERT INTO public.billing_customers (id, tenant_id, company_id, status) VALUES ($1, $2, $3, 'active')", [customer, scope.tenantId, scope.companyId]);
      await rows(scope, `INSERT INTO public.subscriptions (id, tenant_id, company_id, billing_customer_id, plan_id, status, interval, current_period_start, current_period_end)
        VALUES (gen_random_uuid(), $1, $2, $3, (SELECT id FROM public.plans WHERE code = 'business'), 'active', 'monthly', now() - interval '1 day', now() + interval '20 days')`, [scope.tenantId, scope.companyId, customer]);
    }
  });
  // O que fica no banco compartilhado derruba os vizinhos (o down da F5 recusa venda de loja). A trilha é só-inserção e fica.
  afterEach(async () => {
    await admin.query('ROLLBACK').catch(() => undefined);
    await admin.query('ALTER TABLE public.accounting_events DISABLE TRIGGER USER');
    for (const scope of [A, B]) {
      await adminCompanyScope(admin, scope);
      for (const table of LEFTOVERS) await admin.query(`DELETE FROM public.${table} WHERE tenant_id::text = $1`, [scope.tenantId]);
    }
    await admin.query('ALTER TABLE public.accounting_events ENABLE TRIGGER USER');
    await cleanupEstoqueTenant(admin, A.tenantId, [A.companyId, B.companyId]);
  });
  afterAll(async () => {
    for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
    server.closeAllConnections();
    await new Promise((done) => { server.close(done); });
    await Promise.all(databases.map((database) => database.shutdown()));
    await admin.end();
  });

  it('venda confirmada: 1 evento e 1 entrega por destino, com o segredo antigo; 3 rodadas não repetem; B não recebe', async () => {
    const [one, two] = [await destination(A, 'um'), await destination(A, 'dois', { events: ['sale.created'] })];
    await destination(A, 'outro-tipo', { events: ['title.paid'] });
    await destination(B, 'da-b');
    const id = await sale(A);
    for (let i = 0; i < 3; i += 1) { await round(A); await round(B); }
    expect(received.map((item) => item.path).sort()).toEqual(['/dois', '/um']);
    expect(got('um')[0]!.body).toEqual({ id: expect.any(String), type: 'sale.confirmed', recordId: id, companyId: A.companyId, occurredAt: expect.any(String), version: 1 });
    expect(got('dois')[0]!.body.type).toBe('sale.created');
    for (const [path, { secret }] of [['um', one], ['dois', two]] as const) {
      const { raw, headers } = got(path)[0]!;
      expect(headers['x-dz23-signature']).toBe(signWebhookBody(secret, String(headers['x-dz23-timestamp']), raw));
      expect(headers['x-dz23-event-id']).toBe(got('um')[0]!.body.id);
      // O valor inteiro da venda (R$ 987,65): só "987" também aparece por acaso dentro de um UUID.
      expect(raw).not.toMatch(/SINTETICA|987[,.]?65/u);
    }
    expect(await rows(A, 'SELECT count(*)::int AS n FROM public.webhook_outbound_events WHERE company_id = $1', [A.companyId])).toEqual([{ n: 1 }]);
    expect(await rows(A, "SELECT state, attempts FROM public.webhook_deliveries WHERE company_id = $1", [A.companyId])).toEqual([{ state: 'entregue', attempts: 1 }, { state: 'entregue', attempts: 1 }]);
  });

  it('transação que abriu antes e confirma depois não é pulada, mesmo sem ter gravado nada quando as rodadas passaram', async () => {
    await destination(A, 'tarde');
    const late = new Client({ connectionString: appUrl });
    await late.connect();
    try {
      await round(A);
      await late.query('BEGIN');
      const { at } = (await late.query<{ at: string }>("SELECT now()::text AS at, set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [A.tenantId, A.companyId])).rows[0]!;
      const id = randomUUID();
      const other = await sale(A);
      // Mais que a folga de 10 s da janela: sem esperar a transação aberta, a janela já teria passado dela.
      await new Promise((done) => { setTimeout(done, 12_000); });
      for (let i = 0; i < 3; i += 1) await round(A);
      expect(got('tarde').map((item) => item.body.recordId)).toEqual([other]);
      expect(await rows(A, 'SELECT low_water < $2::timestamptz AS waits FROM public.webhook_capture_state WHERE company_id = $1', [A.companyId, at])).toEqual([{ waits: true }]);
      await late.query(SALE, [A.tenantId, A.companyId, id]);
      await late.query('COMMIT');
      await round(A);
      expect(got('tarde').map((item) => item.body.recordId)).toEqual([other, id]);
      // Terminada, a janela volta a andar.
      await round(A);
      await new Promise((done) => { setTimeout(done, 1_000); });
      await round(A);
      expect(await rows(A, 'SELECT low_water > $2::timestamptz - interval \'11 seconds\' AS moved FROM public.webhook_capture_state WHERE company_id = $1', [A.companyId, at])).toEqual([{ moved: true }]);
    } finally {
      await late.end();
    }
  });

  it('só a transação aberta NESTE banco segura a janela: a de outro banco do mesmo servidor não pode gravar aqui', async () => {
    await destination(A, 'vizinho');
    const lowWater = async () => (await rows<{ at: string }>(A, 'SELECT low_water::text AS at FROM public.webhook_capture_state WHERE company_id = $1', [A.companyId]))[0]!.at;
    const elsewhere = new URL(appUrl!);
    elsewhere.pathname = '/postgres';
    const here = new Client({ connectionString: appUrl });
    await here.connect();
    // No CI a senha vem do PGPASSFILE, que vale por banco: a que abriu este serve para o vizinho.
    if (here.password) elsewhere.password = here.password;
    const neighbour = new Client({ connectionString: elsewhere.href });
    await neighbour.connect().catch(async (error: unknown) => { await here.end(); throw error; });
    try {
      // As duas abertas antes da marca. A janela nasce um minuto atrás (a importação do destino): andar é passar daí.
      await Promise.all([here.query('BEGIN'), neighbour.query('BEGIN')]);
      await round(A);
      const start = await lowWater();
      await round(A);
      expect(await lowWater(), 'a deste banco ainda pode gravar um fato antigo').toBe(start);
      await here.query('ROLLBACK');
      await round(A);
      expect(await lowWater(), 'a do outro banco continua aberta e não conta').not.toBe(start);
    } finally {
      await Promise.all([here.end(), neighbour.end()]);
    }
  });

  it('processo com o relógio atrás do relógio do banco: a entrega nova sai na mesma rodada', async () => {
    await destination(A, 'relogio');
    const id = await sale(A);
    const behind = createWebhookDispatcher(config, databases[0]!, quiet, { send: local, now: () => new Date(Date.now() - 2_000) });
    await round(A, behind);
    expect(got('relogio').map((item) => item.body.recordId)).toEqual([id]);
  });

  it('dois processos ao mesmo tempo, muitos fatos: uma chamada por par, e nunca duas ao mesmo destino', async () => {
    const paths = ['p1', 'p2', 'p3'];
    for (const path of paths) await destination(A, path);
    const ids: string[] = [];
    for (let i = 0; i < 25; i += 1) ids.push(await sale(A));
    const busy = new Map<string, number>();
    let overlap = 0;
    const watched: WebhookSender = async (input) => {
      busy.set(input.url, (busy.get(input.url) ?? 0) + 1);
      if (busy.get(input.url)! > 1) overlap += 1;
      // Destino que demora um pouco: sem isso a sobreposição não apareceria.
      try { await new Promise((done) => { setTimeout(done, 40); }); return await local(input); } finally { busy.set(input.url, busy.get(input.url)! - 1); }
    };
    const both = [dispatcher(0, watched), dispatcher(1, watched)];
    for (let i = 0; i < 4; i += 1) await Promise.all(both.map((item) => round(A, item)));
    for (const path of paths) expect(got(path).map((item) => item.body.recordId).sort()).toEqual([...ids].sort());
    expect(overlap).toBe(0);
    expect(new Set(received.map((item) => item.headers['x-dz23-delivery-id'])).size).toBe(75);
  });

  it('a vez vencida: quem perdeu a vez não grava o resultado', async () => {
    await destination(A, 'vez');
    await sale(A);
    const repo = repository();
    const now = new Date();
    await round(A, dispatcher(0, async () => { throw new Error('não deveria enviar aqui'); }));
    await rows(A, "UPDATE public.webhook_deliveries SET next_attempt_at = now() - interval '1 minute' WHERE company_id = $1", [A.companyId]);
    const first = (await repo.claim(A, now))!;
    expect(await repo.claim(A, now)).toBeNull();
    const second = (await repository(1).claim(A, new Date(now.getTime() + 61_000)))!;
    expect(second).toMatchObject({ id: first.id, eventId: first.eventId });
    expect(await repo.complete(A, first, { kind: 'entregue', status: 200 }, now)).toMatchObject({ applied: false });
    expect(await repository(1).complete(A, second, { kind: 'entregue', status: 200 }, now)).toMatchObject({ applied: true });
  });

  it('processo morto no meio do envio: outro processo entrega a MESMA entrega, sem criar outra', async () => {
    await destination(A, 'queda');
    const id = await sale(A);
    hang = true;
    const scope = [`--tenant=${A.tenantId}`, `--company=${A.companyId}`];
    const dying = worker(scope);
    await vi.waitFor(() => expect(got('queda'), dying.output()).toHaveLength(1), { timeout: 60_000, interval: 100 });
    dying.child.kill('SIGKILL');
    await dying.exit;
    hang = false;
    expect(await rows(A, 'SELECT state, attempts FROM public.webhook_deliveries WHERE company_id = $1', [A.companyId])).toEqual([{ state: 'enviando', attempts: 1 }]);
    await round(A);
    expect(got('queda'), 'a vez do morto ainda não venceu').toHaveLength(1);
    await rows(A, "UPDATE public.webhook_deliveries SET lease_until = now() - interval '1 second' WHERE company_id = $1", [A.companyId]);
    const next = worker([...scope, '--once']);
    expect(await next.exit, next.output()).toBe(0);
    const calls = got('queda');
    expect(calls.map((item) => item.body.recordId)).toEqual([id, id]);
    expect(new Set(calls.map((item) => `${item.headers['x-dz23-event-id']}|${item.headers['x-dz23-delivery-id']}`)).size).toBe(1);
    expect(await rows(A, 'SELECT state, attempts FROM public.webhook_deliveries WHERE company_id = $1', [A.companyId])).toEqual([{ state: 'entregue', attempts: 2 }]);
  });

  it('dois processos juntos acham as empresas sozinhos, entregam uma vez, rodam as rotinas, e não escrevem segredo, endereço nem conteúdo no log', async () => {
    const targets = [await destination(A, 'proc-a'), await destination(B, 'proc-b')];
    const running = [worker([]), worker([])];
    for (const item of running) await vi.waitFor(() => expect(item.output()).toContain('worker.started'), { timeout: 60_000, interval: 100 });
    const ids: string[][] = [[], []];
    for (let i = 0; i < 10; i += 1) for (const [index, scope] of [A, B].entries()) ids[index]!.push(await sale(scope));
    await vi.waitFor(() => { expect(new Set(got('proc-a').map((item) => item.body.id)).size).toBe(10); expect(new Set(got('proc-b').map((item) => item.body.id)).size).toBe(10); }, { timeout: 60_000, interval: 100 });
    for (const item of running) await vi.waitFor(() => expect(item.output()).toMatch(/integracoes\.tick"/u), { timeout: 60_000, interval: 200 });
    // Mais algumas rodadas dos dois: nada se repete.
    await new Promise((done) => { setTimeout(done, 1_500); });
    for (const item of running) item.stop();
    expect(await Promise.all(running.map((item) => item.exit))).toEqual([0, 0]);
    expect(got('proc-a').map((item) => item.body.recordId).sort()).toEqual([...ids[0]!].sort());
    expect(got('proc-b').map((item) => item.body.recordId).sort()).toEqual([...ids[1]!].sort());
    const output = running.map((item) => item.output()).join('');
    expect(output).toMatch(/pedidos-das-lojas.*limpeza-webhooks/u);
    expect(output).toContain('webhook.attempt');
    for (const { secret } of targets) expect(output).not.toContain(secret);
    expect(output).not.toMatch(/destino\.exemplo|SINTETICA|whsec_|"level":"error"/u);
  });

  it('parada pedida: o envio em andamento termina e é gravado', async () => {
    await destination(A, 'parada');
    slowMs = 2_000;
    await sale(A);
    const running = worker([`--tenant=${A.tenantId}`, `--company=${A.companyId}`]);
    await vi.waitFor(() => expect(got('parada'), running.output()).toHaveLength(1), { timeout: 60_000, interval: 50 });
    running.stop();
    expect(await running.exit, running.output()).toBe(0);
    expect(await rows(A, 'SELECT state, attempts FROM public.webhook_deliveries WHERE company_id = $1', [A.companyId])).toEqual([{ state: 'entregue', attempts: 1 }]);
  });

  it('parada pedida: a rodada que espera o banco termina antes de o banco fechar', async () => {
    await destination(A, 'rodada');
    await round(A);
    const id = await sale(A);
    const holder = new Client({ connectionString: migrationUrl });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [A.tenantId, A.companyId]);
      // A rodada vai esperar esta linha ao gravar a entrega.
      expect((await holder.query('SELECT 1 FROM public.webhook_endpoints WHERE company_id = $1 FOR UPDATE', [A.companyId])).rowCount).toBe(1);
      const holderPid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      const running = worker([`--tenant=${A.tenantId}`, `--company=${A.companyId}`]);
      await vi.waitFor(async () => expect((await admin.query("SELECT 1 FROM pg_locks WHERE NOT granted AND $1::int = ANY (pg_blocking_pids(pid))", [holderPid])).rowCount, running.output()).toBeGreaterThan(0), { timeout: 60_000, interval: 100 });
      running.stop();
      await vi.waitFor(() => expect(running.output()).toContain('worker.stopping'), { timeout: 10_000, interval: 50 });
      await new Promise((done) => { setTimeout(done, 1_000); });
      await holder.query('ROLLBACK');
      expect(await running.exit, running.output()).toBe(0);
      expect(running.output()).not.toContain('"level":"error"');
    } finally {
      await holder.end();
    }
    await round(A);
    expect(got('rodada').map((item) => item.body.recordId)).toEqual([id]);
  });

  it('quem cadastrou perdeu o acesso: não recebe, o destino é pausado com aviso na trilha, e o resto da empresa segue', async () => {
    const gone = randomUUID();
    const { id } = await destination(A, 'saiu', {}, gone);
    await destination(A, 'fica');
    await sale(A);
    await round(A);
    expect(received.map((item) => item.path)).toEqual(['/fica']);
    expect(await rows(A, 'SELECT status, pause_code FROM public.webhook_endpoints WHERE id = $1', [id])).toEqual([{ status: 'pausado', pause_code: 'WEBHOOK_RESPONSIBLE_WITHOUT_ACCESS' }]);
    expect(await rows(A, "SELECT actor_kind, record_id FROM public.audit_trail WHERE company_id = $1 AND action = 'developer.webhook.paused'", [A.companyId])).toEqual([{ actor_kind: 'system', record_id: id }]);
  });

  it('falha: 1 min e 5 min; só falha por mais de uma hora → pausado com aviso; retomar entrega o que ficou', async () => {
    const { id } = await destination(A, 'falha');
    for (let i = 0; i < 21; i += 1) await sale(A);
    const repo = repository();
    await round(A, dispatcher(0, async () => ({ ok: false, status: 503, durationMs: 1, responseSnippet: 'SINTETICO' })));
    const base = Date.now();
    const gaps = await rows<{ s: number }>(A, 'SELECT round(extract(epoch FROM next_attempt_at - updated_at))::int AS s FROM public.webhook_deliveries WHERE company_id = $1', [A.companyId]);
    expect(new Set(gaps.map((row) => row.s))).toEqual(new Set([60]));
    const second = new Date(base + 61_000);
    const again = (await repo.claim(A, second))!;
    await repo.complete(A, again, { kind: 'falhou', status: 503, code: 'WEBHOOK_RESPONSE_NOT_OK' }, second);
    expect((await repo.list(A, {})).find((item) => item.id === again.id)?.nextAttemptAt?.getTime()).toBe(second.getTime() + 300_000);
    const later = new Date(base + 3_700_000);
    const last = (await repo.claim(A, later))!;
    expect(await repo.complete(A, last, { kind: 'falhou', status: 503, code: 'WEBHOOK_RESPONSE_NOT_OK' }, later)).toEqual({ applied: true, paused: true });
    expect(await repo.claim(A, new Date(base + 9_000_000))).toBeNull();
    expect(await rows(A, "SELECT count(*)::int AS n FROM public.audit_trail WHERE company_id = $1 AND action = 'developer.webhook.paused'", [A.companyId])).toEqual([{ n: 1 }]);
    expect(await repo.resume(B, id, new Date())).toBe(false);
    expect(await repo.resume(A, id, new Date())).toBe(true);
    await round(A);
    expect(got('falha')).toHaveLength(21);
  });

  it('esgotou as 7 tentativas: não entregue; o reenvio manual sai com o mesmo id, e outra empresa não reenvia', async () => {
    await destination(A, 'esgota');
    await sale(A);
    const repo = repository();
    await round(A, dispatcher(0, async () => ({ ok: false, status: 500, durationMs: 1, responseSnippet: '' })));
    let at = Date.now();
    for (let attempt = 2; attempt <= 7; attempt += 1) {
      at += 86_400_001;
      const claim = (await repo.claim(A, new Date(at)))!;
      expect(claim.attempt).toBe(attempt);
      await repo.complete(A, claim, { kind: 'falhou', status: 500, code: 'WEBHOOK_RESPONSE_NOT_OK' }, new Date(at));
    }
    const [delivery] = await repo.list(A, { state: 'nao_entregue' });
    expect(delivery).toMatchObject({ attempts: 7 });
    expect([await repo.resend(B, delivery!.id, new Date()), await repo.resend(A, delivery!.id, new Date()), await repo.resend(A, delivery!.id, new Date())]).toEqual(['nao_encontrada', 'ok', 'estado']);
    await repo.resume(A, delivery!.endpointId, new Date());
    await round(A);
    expect(got('esgota').map((item) => item.headers['x-dz23-delivery-id'])).toEqual([delivery!.id]);
  });

  it('fatos de verdade: a venda da loja vira venda e título, e a saída que cruza o mínimo vira estoque baixo', async () => {
    await destination(A, 'real', { events: ['sale.confirmed', 'title.created', 'stock.low', 'contact.created'] });
    const database = databases[0]!;
    await database.withTenantScope(A, (tx) => provisionFinanceDefaults(tx, A));
    const simulator = await startMarketplacesSimulator({});
    try {
      const product = await createCatalogProduct(admin, A, { name: 'Caneca', salePrice: '49.90' });
      const location = randomUUID();
      await rows(A, "INSERT INTO public.inventory_locations (id, tenant_id, company_id, code, name, created_by) VALUES ($1, $2, $3, 'LOJA', 'Depósito SINTETICO', 'teste')", [location, A.tenantId, A.companyId]);
      const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository());
      await database.withTenantScope(A, (tx) => ledger.post(tx, A, 'teste', [{ kind: 'entry', productId: product, locationId: location, lotId: null, qtyMilli: 10_000, valueCents: 10_000, origin: { kind: 'teste', id: randomUUID() }, effectKey: 'abertura', reason: 'SINTETICO' }]));
      await rows(A, 'UPDATE public.inventory_item_stock SET min_stock = 9 WHERE product_id = $1 AND company_id = $2', [product, A.companyId]);
      const remote = simulator.store('nuvemshop');
      let clock = Date.now();
      const provider = new SimulatorMarketplaceProvider({ store: 'nuvemshop', baseUrl: simulator.url, timeoutMs: 3_000, allowUnconfirmed: true });
      const { intake, mappings } = createMarketplaceRuntime({ database, credentialSecret: config.get('JWT_SECRET'), now: () => new Date(clock), provider: () => provider, audit: new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' }) });
      const connectionId = randomUUID();
      const grant = await provider.exchangeAuthorization({ kind: 'codigo', code: remote.authorizationCode(), redirectUri: 'http://127.0.0.1/volta' });
      const { grantToCredentialSet } = await import('../api/src/marketplaces/connection-definitions.js');
      await new DrizzleIntegrationConnectionRepository(database).upsert({ ...A, id: connectionId, providerId: 'nuvemshop', status: 'connected', lastTestedAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
        credential: new IntegrationCredentialCrypto({ secret: config.get('JWT_SECRET'), keyId: 'integration-v1' }).encryptCredentialSet(grantToCredentialSet(grant), { ...A, providerId: 'nuvemshop', connectionId }) });
      const store = await intake.configureStore(A, { marketplace: 'nuvemshop', externalStoreId: remote.storeId, connectionId, displayName: 'Loja SINTETICA', locationId: location, payoutTermDays: 30 }, 'dona');
      await intake.activateStore(A, store.id, 'dona');
      await mappings.link(A, store.id, { listingId: 'A-1', variationId: null, sku: null, itemId: product, variantId: null }, 'dona');
      const { id: order } = remote.addOrder({ items: [{ listingId: 'A-1', title: 'Caneca SINTETICA', quantity: 2, unitPriceCents: 4_990 }], shippingCents: 0, discountCents: 0 });
      remote.pay(order);
      await intake.receive(A, store.id, { resource: 'pedido', externalId: order, externalStoreId: remote.storeId, deliveryId: null, authenticity: 'assinatura' });
      clock += 6_000;
      await intake.processPending(A, store.id, 10);
      const [found] = await rows<{ sale: string; title: string }>(A, `SELECT o.sales_document_id::text AS sale, d.id::text AS title FROM public.marketplace_orders AS o
        JOIN public.fin_documents AS d ON d.company_id = o.company_id AND d.origin = 'venda' WHERE o.company_id = $1`, [A.companyId]);
      await round(A);
      await round(A);
      expect(got('real').map(({ body }) => [body.type, body.recordId]).filter(([type]) => type !== 'contact.created').sort()).toEqual([['sale.confirmed', found!.sale], ['stock.low', product], ['title.created', found!.title]]);
    } finally {
      await simulator.close();
    }
  });

  it('pelo portal, no Postgres: cadastra, recebe, vê o andamento, religa e reenvia; a empresa B não vê nada', async () => {
    const context = await buildTestApp({ NODE_ENV: 'development', DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '30000', RATE_LIMIT_MAX: '100000' });
    try {
      const { app } = context;
      const headersOf = async (scope: EstoqueScope) => {
        const session = await context.sessions.createSession({ userId: owner, tenantId: scope.tenantId, companyIds: [scope.companyId], allowedBusinessUnitIds: [], role: 'tenant_owner', metadata: {}, expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
        const token = await new SignJWT({ tenantId: scope.tenantId, role: 'tenant_owner', allowedRoles: ['tenant_owner'], allowedCompanyIds: [scope], sessionId: session.id })
          .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(owner).setIssuedAt().setExpirationTime('1h').sign(new TextEncoder().encode(config.get('JWT_SECRET')));
        return { authorization: `Bearer ${token}`, 'x-company-id': scope.companyId };
      };
      const [a, b] = [await headersOf(A), await headersOf(B)];
      const call = (method: 'GET' | 'POST', url: string, headers: Record<string, string>, payload?: Record<string, unknown>) => app.inject({ method, url: `/api/developer/webhooks${url}`, headers, ...(payload ? { payload } : {}) });
      expect(app.webhookDeliveries).toBeInstanceOf(PostgresWebhookDeliveryRepository);
      const created = await call('POST', '', a, { name: 'Portal SINTETICO', url: 'https://destino.exemplo/portal', events: ['sale.confirmed'], environment: 'production' });
      expect(created.statusCode, created.body).toBe(200);
      const { webhook, oneTimeSecret } = created.json().data as { webhook: { id: string }; oneTimeSecret: string };
      // O endereço público vira o servidor local só no envio do teste.
      const attempts: Array<{ secret: string; deliveryId: string }> = [];
      const id = await sale(A);
      await round(A, dispatcher(0, async (input) => { attempts.push(input); return { ok: false, status: 500, durationMs: 1, responseSnippet: '' }; }));
      expect(attempts.map((item) => item.secret)).toEqual([oneTimeSecret]);
      const listed = await call('GET', '', a);
      expect(listed.json().data).toEqual([expect.objectContaining({ id: webhook.id, delivery: expect.objectContaining({ status: 'ativo', consecutiveFailures: 1 }) })]);
      expect(listed.body).not.toContain(oneTimeSecret);
      const [delivery] = (await call('GET', '/deliveries', a)).json().data as Array<{ id: string }>;
      expect(delivery).toMatchObject({ webhookId: webhook.id, event: 'sale.confirmed', recordId: id, state: 'pendente', attempts: 1, status: 500 });
      expect((await call('POST', `/deliveries/${delivery!.id}/resend`, a)).statusCode).toBe(409);
      await rows(A, "UPDATE public.webhook_deliveries SET state = 'nao_entregue', attempts = 7, next_attempt_at = NULL WHERE company_id = $1", [A.companyId]);
      expect((await call('GET', '/deliveries', b)).json().data).toEqual([]);
      expect((await call('POST', `/deliveries/${delivery!.id}/resend`, b)).statusCode).toBe(404);
      expect((await call('POST', `/${webhook.id}/resume`, b)).statusCode).toBe(404);
      expect((await call('POST', `/deliveries/${delivery!.id}/resend`, a)).statusCode).toBe(200);
      await rows(A, "UPDATE public.webhook_endpoints SET status = 'pausado', paused_at = now(), pause_code = 'WEBHOOK_DESTINATION_FAILING' WHERE company_id = $1", [A.companyId]);
      expect((await call('POST', `/${webhook.id}/resume`, a)).statusCode).toBe(200);
      await round(A, dispatcher(0, async (input) => { attempts.push(input); return { ok: true, status: 200, durationMs: 1, responseSnippet: '' }; }));
      expect(attempts.map((item) => item.deliveryId)).toEqual([delivery!.id, delivery!.id]);
      // A trilha guarda quem mexeu, sem o segredo.
      const trail = JSON.stringify(context.auditTrail);
      for (const action of ['webhook.created', 'webhook.resumed', 'webhook.delivery_resent']) expect(trail).toContain(action);
      expect(trail).not.toContain(oneTimeSecret);
      expect(JSON.stringify(await rows(A, "SELECT data FROM public.workspace_records WHERE company_id = $1 AND resource = 'modules'", [A.companyId]))).not.toContain(oneTimeSecret);
    } finally {
      await context.close();
    }
  });

  it('limpeza: apaga o antigo, mantém o recente e o que a janela ainda relê; o app não apaga direto; outra empresa não limpa', async () => {
    await destination(A, 'limpa');
    await sale(A);
    await sale(A);
    await round(A);
    const [old] = await rows<{ id: string }>(A, 'SELECT id::text AS id FROM public.webhook_outbound_events WHERE company_id = $1 ORDER BY id', [A.companyId]);
    const age = async (what: string) => {
      await rows(A, `UPDATE public.webhook_outbound_events SET occurred_at = now() - interval '${what}' WHERE id = $1`, [old!.id]);
      await rows(A, `UPDATE public.webhook_deliveries SET updated_at = now() - interval '${what}' WHERE event_id = $1`, [old!.id]);
    };
    await age('29 days');
    expect(await purgeWebhooks(databases[0]!, A, 30)).toEqual({ deliveries: 0, events: 0 });
    await age('31 days');
    await rows(A, "UPDATE public.webhook_capture_state SET low_water = now() - interval '40 days' WHERE company_id = $1", [A.companyId]);
    expect(await purgeWebhooks(databases[0]!, A, 30)).toEqual({ deliveries: 0, events: 0 });
    await rows(A, 'UPDATE public.webhook_capture_state SET low_water = now() WHERE company_id = $1', [A.companyId]);
    expect(await purgeWebhooks(databases[0]!, A, 30)).toEqual({ deliveries: 1, events: 1 });
    await expect(purgeWebhooks(databases[0]!, A, 6)).rejects.toMatchObject({ cause: { code: '22023' } });
    const app = new Client({ connectionString: appUrl });
    await app.connect();
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, false), set_config('dz23.company_id', $2, false)", [B.tenantId, B.companyId]);
      await expect(app.query('SELECT * FROM dz23_private.webhook_purge($1, $2, 30, 10)', [A.tenantId, A.companyId])).rejects.toMatchObject({ code: '42501' });
      for (const table of ['webhook_endpoints', 'webhook_outbound_events', 'webhook_deliveries', 'webhook_capture_state']) {
        expect((await app.query(`SELECT 1 FROM public.${table} WHERE company_id = $1`, [A.companyId])).rowCount).toBe(0);
        await expect(app.query(`DELETE FROM public.${table}`)).rejects.toMatchObject({ code: '42501' });
      }
      await expect(app.query("INSERT INTO public.webhook_outbound_events (tenant_id, company_id, source_kind, source_id, type, area, record_id, occurred_at) VALUES ($1, $2, 'trilha', 'x', 'sale.confirmed', 'sales', 'x', now())", [A.tenantId, A.companyId])).rejects.toMatchObject({ code: '42501' });
      await expect(app.query('SELECT * FROM dz23_private.webhook_worker_companies()')).rejects.toMatchObject({ code: '42501' });
    } finally {
      await app.end();
    }
  });

  it('up → down → up; o down recusa com entrega gravada e fora de transação', async () => {
    await destination(A, 'ciclo');
    await sale(A);
    await round(A);
    await admin.query('BEGIN');
    await expect(admin.query(downSql)).rejects.toThrow(/DOWN_COM_DADOS/u);
    await admin.query('ROLLBACK');
    const statements = downSql.split(/(?<=;)\n(?=SET LOCAL|SELECT|-- Marca|DO )/u);
    const outside = async () => { for (const statement of statements) await admin.query(statement); };
    await expect(outside()).rejects.toThrow(/DOWN_NOT_IN_TRANSACTION|DOWN_COM_DADOS/u);
    await admin.query('BEGIN');
    try {
      for (const table of ['webhook_deliveries', 'webhook_outbound_events', 'webhook_endpoints', 'webhook_capture_state']) await admin.query(`DELETE FROM public.${table}`);
      await admin.query(downSql);
      expect((await admin.query("SELECT to_regclass('public.webhook_deliveries') AS t, to_regclass('public.idx_workspace_records_webhooks') AS i")).rows).toEqual([{ t: null, i: null }]);
      await admin.query(upSql);
      expect((await admin.query("SELECT to_regclass('public.webhook_deliveries')::text AS t")).rows).toEqual([{ t: 'webhook_deliveries' }]);
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
