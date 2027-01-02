import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { sql } from 'drizzle-orm';
import Fastify from 'fastify';
import { Client, Pool } from 'pg';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { MigrationEngine } from '../api/src/database/migration/migration.engine.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { runOmnichannelOutboxWorkerFromProcess } from '../api/src/scheduler/omnichannel-outbox.runtime.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyRequest } from 'fastify';

/*
 * Queda real de conexão: o servidor encerra a conexão (pg_terminate_backend) parada no pool, em uso entre dois comandos, no meio de um comando e
 * no próprio "begin". Vale para o pool da aplicação, o dos agendadores, o do envio do atendimento e o do motor de migração (que aqui só confere o
 * que já está aplicado). Exigido: nenhuma exceção não tratada, o erro na mão de quem usava, e o pool funcionando depois.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL ?? '';
const schedulerUrl = process.env.RLS_SCHEDULER_DATABASE_INTEGRATION_URL ?? '';
const workerUrl = process.env.RLS_OMNICHANNEL_WORKER_DATABASE_INTEGRATION_URL ?? '';
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL ?? '';
const describeWithDatabase = describeWithIntegrationDatabase([
  'TENANT_DATABASE_INTEGRATION_URL', 'RLS_SCHEDULER_DATABASE_INTEGRATION_URL', 'RLS_OMNICHANNEL_WORKER_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL',
]);

/** Só conexões deste banco. O papel de login encerra as próprias conexões; `SET ROLE NONE` volta a ele quando a URL entra em outro papel. */
const KILL = 'SELECT pg_catalog.pg_terminate_backend(pid) AS killed FROM pg_catalog.pg_stat_activity WHERE pid = $1 AND datname = pg_catalog.current_database()';
/** Outro processo derruba a conexão enquanto este está parado: o pool ainda não sabe da queda quando empresta a conexão. */
const KILL_SCRIPT = `const { Client } = require('pg');
(async () => {
  const client = new Client({ connectionString: process.env.KILL_URL });
  await client.connect();
  await client.query('SET ROLE NONE');
  const { rows } = await client.query(process.env.KILL_SQL, [Number(process.env.KILL_PID)]);
  await client.end();
  await new Promise((resolve) => setTimeout(resolve, 200));
  process.exit(rows[0]?.killed ? 0 : 1);
})().catch(() => process.exit(2));`;

const wait = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });
type Runner = { execute(query: ReturnType<typeof sql>): Promise<{ rows: unknown[] }> };
const pidOf = async (runner: Runner) => (await runner.execute(sql`SELECT pg_catalog.pg_backend_pid() AS pid`)).rows[0] as { pid: number };

describeWithDatabase('queda de conexão do Postgres', () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => { unhandled.push(error); };
  const lost: string[] = [];
  const killers = new Map<string, Client>();
  let database: DatabaseService;

  const killer = (url: string) => killers.get(url) as Client;
  const kill = async (url: string, pid: number) => { expect((await killer(url).query(KILL, [pid])).rows).toEqual([{ killed: true }]); };

  beforeAll(async () => {
    process.on('uncaughtException', onUnhandled);
    process.on('unhandledRejection', onUnhandled);
    vi.spyOn(process.stderr, 'write').mockImplementation(((text: string) => { if (String(text).includes('database.connection_lost')) lost.push(String(text)); return true; }) as never);
    for (const url of [appUrl, schedulerUrl, workerUrl, migrationUrl]) {
      const client = new Client({ connectionString: url });
      await client.connect();
      await client.query('SET ROLE NONE');
      killers.set(url, client);
    }
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_SCHEDULER_URL: schedulerUrl, DATABASE_POOL_MAX: '2', DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '20000', DATABASE_IDLE_TIMEOUT: '60000',
    })));
  });

  afterEach(async () => {
    await wait(50);
    const messages = unhandled.splice(0).map((error) => (error instanceof Error ? error.message : 'sem mensagem'));
    const logged = lost.splice(0).join('');
    expect(messages, 'exceção não tratada derruba a API').toEqual([]);
    for (const url of [appUrl, schedulerUrl, workerUrl, migrationUrl].map((value) => new URL(value))) {
      for (const secret of [url.hostname, url.username, url.password].filter(Boolean)) expect(logged.includes(secret), 'o registro não cita endereço, usuário nem senha').toBe(false);
    }
  });

  afterAll(async () => {
    try {
      await Promise.allSettled([database?.shutdown(), ...[...killers.values()].map((client) => client.end())]);
    } finally {
      vi.restoreAllMocks();
      process.off('uncaughtException', onUnhandled);
      process.off('unhandledRejection', onUnhandled);
    }
  });

  for (const [name, url, client] of [
    ['aplicação', appUrl, () => database.getClient()],
    ['agendadores', schedulerUrl, () => database.getSchedulerClient()],
  ] as const) {
    it(`${name}: parada no pool, é descartada, sai uma linha no registro e a próxima consulta abre outra`, async () => {
      const before = (await pidOf(client())).pid;
      await kill(url, before);
      await wait(150);
      if (url === appUrl) expect(database.metrics().poolSize).toBe(0);
      expect(lost).toHaveLength(1);
      expect((await pidOf(client())).pid).not.toBe(before);
    });

    it(`${name}: em uso numa transação, entre dois comandos, o comando seguinte falha e o pool segue`, async () => {
      for (let round = 0; round < 3; round += 1) {
        await expect(client().transaction(async (tx) => {
          await kill(url, (await pidOf(tx)).pid);
          await wait(150);
          await tx.execute(sql`SELECT 1`);
        })).rejects.toThrow();
        expect((await pidOf(client())).pid).toBeGreaterThan(0);
      }
      expect(lost).toHaveLength(3);
    });

    it(`${name}: em uso numa transação, no meio de um comando, quem espera recebe o erro e o pool segue`, async () => {
      await expect(client().transaction(async (tx) => {
        const { pid } = await pidOf(tx);
        const running = tx.execute(sql`SELECT pg_catalog.pg_sleep(15)`);
        // Quem espera é o expect lá em cima; aqui só evita acusar a recusa que chega antes do await.
        running.catch(() => undefined);
        await wait(100);
        await kill(url, pid);
        await running;
      })).rejects.toThrow();
      expect((await pidOf(client())).pid).toBeGreaterThan(0);
    });
  }

  it('queda percebida só no "begin": a transação falha e a vaga do pool não se perde', async () => {
    for (let round = 0; round < 2; round += 1) {
      const { pid } = await pidOf(database.getClient());
      const child = spawnSync(process.execPath, ['-e', KILL_SCRIPT], {
        cwd: fileURLToPath(new URL('../', import.meta.url)), env: { ...process.env, KILL_URL: appUrl, KILL_SQL: KILL, KILL_PID: String(pid) }, timeout: 20_000,
      });
      expect(child.status).toBe(0);
      let entered = false;
      await expect(database.getClient().transaction(async () => { entered = true; })).rejects.toThrow();
      expect(entered).toBe(false);
      // Pool de duas vagas: se a conexão morta continuasse contada, na segunda volta esta consulta venceria o prazo de 5 s.
      // O erro chega a quem usa um instante antes de o soquete fechar.
      await vi.waitFor(() => { expect(database.metrics().activeConnections).toBe(0); }, 2_000);
      expect((await pidOf(database.getClient())).pid).not.toBe(pid);
    }
  });

  it('pedido HTTP em andamento responde 503 "tente de novo", sem detalhe do banco, é feito uma vez só, e o seguinte responde 200', async () => {
    const app = Fastify({ logger: false });
    await registerErrorHandlerPlugin(app);
    let feitos = 0;
    const consultar = async (request: FastifyRequest) => database.getClient().transaction(async (tx) => {
      feitos += 1;
      const { pid } = await pidOf(tx);
      if ((request.query as { derrubar?: string }).derrubar) {
        await kill(appUrl, pid);
        await wait(150);
      }
      await tx.execute(sql`SELECT 1`);
      return { ok: true };
    });
    app.get('/consulta', consultar);
    app.post('/consulta', consultar);
    try {
      for (const method of ['GET', 'POST'] as const) {
        feitos = 0;
        const failed = await app.inject({ method, url: '/consulta?derrubar=1' });
        expect([failed.statusCode, failed.headers['retry-after']]).toEqual([503, '5']);
        expect(failed.json()).toMatchObject({ error: { code: 'REQUEST_INTERRUPTED', details: {} } });
        expect(failed.body).not.toMatch(/terminat|select|connection|postgres|57P01|ECONN/iu);
        // Repetir é de quem pediu: o servidor não refaz o pedido, nem o que só lê nem o que grava.
        expect(feitos).toBe(1);
      }
      const next = await app.inject('/consulta');
      expect([next.statusCode, next.json()]).toEqual([200, { ok: true }]);
    } finally {
      await app.close();
    }
  });

  it('envio do atendimento: o pool do processo aguenta a queda parada e em uso, e a fila continua sendo lida', async () => {
    const output: Record<string, unknown>[] = [];
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(((text: string) => { try { output.push(JSON.parse(String(text)) as Record<string, unknown>); } catch { /* saída do próprio vitest */ } return true; }) as never);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const queries = vi.spyOn(Pool.prototype, 'query');
    const signals = ['SIGTERM', 'SIGINT'] as const;
    const known = signals.map((signal) => process.listeners(signal));
    const environment = {
      DATABASE_OMNICHANNEL_WORKER_URL: workerUrl, DATABASE_SSL: 'false', DATABASE_CONNECTION_TIMEOUT: '5000', OMNICHANNEL_WORKER_HEALTH_PORT: '0', OMNICHANNEL_WORKER_HEALTH_HOST: '127.0.0.1',
      OMNICHANNEL_WORKER_INTERVAL_MS: '3600000', OMNICHANNEL_API_INTERNAL_URL: '', OMNICHANNEL_WORKER_SERVICE_TOKEN: '', OMNICHANNEL_OUTBOX_DISPATCH_MODE: '', OUTBOX_WORKER_ONCE: 'false',
      SOFIA_CHANNEL_SEND_TIMEOUT_MS: '', OMNICHANNEL_WORKER_DISPATCH_TIMEOUT_MS: '',
    };
    for (const [name, value] of Object.entries(environment)) vi.stubEnv(name, value);
    try {
      await runOmnichannelOutboxWorkerFromProcess();
      const port = output.find((line) => line.event === 'health.listening')?.port;
      const pool = queries.mock.contexts.find((context) => (context as Pool).options.application_name === 'dz23-worker-omnichannel') as Pool;
      const health = async () => (await fetch(`http://127.0.0.1:${String(port)}/health`)).status;
      const losses = () => output.filter((line) => line.event === 'database.pool_error');
      expect(await health()).toBe(200);

      const idle = (await pool.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]?.pid ?? 0;
      await kill(workerUrl, idle);
      await wait(150);
      expect(losses()).toHaveLength(1);
      expect(await health()).toBe(200);

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await kill(workerUrl, (await client.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]?.pid ?? 0);
        await wait(150);
        await expect(client.query('SELECT 1')).rejects.toThrow();
      } finally {
        client.release();
      }
      expect(losses()).toHaveLength(2);
      expect(Object.keys(losses()[1] ?? {}).sort()).toEqual(['code', 'event', 'level', 'msg', 'service', 'time']);
      expect(await health()).toBe(200);
    } finally {
      const added = signals.map((signal, index) => process.listeners(signal).filter((listener) => !known[index]?.includes(listener)));
      (added[0]?.[0] as (() => void) | undefined)?.();
      await vi.waitFor(() => { expect(exit).toHaveBeenCalled(); }, 5_000);
      signals.forEach((signal, index) => { for (const listener of added[index] ?? []) process.off(signal, listener); });
      vi.unstubAllEnvs();
      for (const spy of [stdout, exit, queries]) spy.mockRestore();
    }
  });

  it('motor de migração: queda em uso devolve o erro, e a execução seguinte funciona', async () => {
    const engine = () => new MigrationEngine({ databaseUrl: migrationUrl, migrationsDirectory: fileURLToPath(new URL('../api/src/database/migration/scripts', import.meta.url)) });
    const holder = new Client({ connectionString: migrationUrl });
    await holder.connect();
    try {
      // Com o controle de migrações travado, o motor para no meio do trabalho, já com a trava geral dele.
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE public.schema_migrations IN ACCESS EXCLUSIVE MODE');
      const holderPid = (await holder.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]?.pid ?? 0;
      const running = engine().run();
      running.catch(() => undefined);
      const waiting = await vi.waitFor(async () => {
        const { rows } = await killer(migrationUrl).query<{ pid: number }>('SELECT pid FROM pg_catalog.pg_stat_activity WHERE datname = pg_catalog.current_database() AND usename = SESSION_USER AND $1 = ANY (pg_catalog.pg_blocking_pids(pid))', [holderPid]);
        expect(rows).toHaveLength(1);
        return rows[0]?.pid ?? 0;
      }, { timeout: 10_000, interval: 50 });
      await kill(migrationUrl, waiting);
      await expect(running).rejects.toThrow();
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
    expect(await engine().run()).toMatchObject({ pending: 0, applied: 0 });
  });
});
