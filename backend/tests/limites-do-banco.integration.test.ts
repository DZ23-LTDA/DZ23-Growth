import { randomUUID } from 'node:crypto';
import { setTimeout as esperar } from 'node:timers/promises';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { normalizeError } from '../api/src/core/errors.js';
import { DatabaseService } from '../api/src/database/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';

/* Os limites de tempo e a ação depois do COMMIT, no PostgreSQL real. Só travas consultivas com chave própria: nenhuma linha é escrita. */
const comBanco = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL']);

comBanco('limites de tempo do banco, no PostgreSQL', () => {
  const scope = { tenantId: randomUUID(), companyId: randomUUID() };
  const chave = (nome: string): string => `teste-limites:${scope.tenantId}:${nome}`;
  const outro = new Client({ connectionString: process.env.TENANT_DATABASE_INTEGRATION_URL });
  let database: DatabaseService;

  const travar = (tx: DatabaseTransaction, nome: string) => tx.execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${chave(nome)}, 0))`);
  /** Outra conexão consegue a trava agora? */
  const livre = async (nome: string): Promise<boolean> => {
    const { rows } = await outro.query('SELECT pg_catalog.pg_try_advisory_lock(pg_catalog.hashtextextended($1, 0)) AS ok', [chave(nome)]);
    if (rows[0].ok) await outro.query('SELECT pg_catalog.pg_advisory_unlock(pg_catalog.hashtextextended($1, 0))', [chave(nome)]);
    return rows[0].ok as boolean;
  };

  beforeAll(async () => {
    await outro.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL!, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000',
      DATABASE_IDLE_IN_TRANSACTION_TIMEOUT: '1000', DATABASE_LOCK_TIMEOUT: '500', DATABASE_POOL_MAX: '4',
    })));
  });
  afterAll(async () => { await outro.end(); await database.shutdown(); });

  it('transação parada é encerrada, a trava dela fica livre, e o pool continua servindo', async () => {
    const erro = await database.withTenantScope(scope, async (tx) => {
      await travar(tx, 'parada');
      await esperar(1_800);
      expect(await livre('parada')).toBe(true);
      await tx.execute(sql`SELECT 1`);
    }).then(() => null, (falha: unknown) => falha);
    expect(normalizeError(erro)).toMatchObject({ statusCode: 503, code: 'REQUEST_INTERRUPTED' });
    expect((await database.withTenantScope(scope, (tx) => tx.execute(sql`SELECT 7 AS n`))).rows).toEqual([{ n: 7 }]);
  });

  it('trabalho longo que não para entre os comandos passa do limite sem ser encerrado', async () => {
    const inicio = Date.now();
    const total = await database.withTenantScope(scope, async (tx) => {
      let passos = 0;
      for (; Date.now() - inicio < 2_500; passos += 1) { await tx.execute(sql`SELECT pg_catalog.pg_sleep(0.2)`); await esperar(50); }
      await tx.execute(sql`SELECT pg_catalog.pg_sleep(1.5)`);
      return passos;
    });
    expect(total).toBeGreaterThan(5);
  });

  it('espera por trava acaba no limite, com resposta de "tente de novo"', async () => {
    await outro.query('SELECT pg_catalog.pg_advisory_lock(pg_catalog.hashtextextended($1, 0))', [chave('ocupada')]);
    const inicio = Date.now();
    const erro = await database.withTenantScope(scope, (tx) => travar(tx, 'ocupada')).catch((falha: unknown) => falha);
    await outro.query('SELECT pg_catalog.pg_advisory_unlock(pg_catalog.hashtextextended($1, 0))', [chave('ocupada')]);
    expect(Date.now() - inicio).toBeLessThan(5_000);
    expect(normalizeError(erro)).toMatchObject({ statusCode: 503, code: 'DATABASE_BUSY' });
  });

  it('a ação roda sem transação aberta e com a trava na mão; no fim, tudo livre, também quando ela ou a decisão falha', async () => {
    const visto = await database.withTenantScopeThen(scope, async (tx, hold) => {
      await hold(chave('acao'), 'exclusive');
      const { rows } = await tx.execute(sql`SELECT pg_catalog.pg_backend_pid() AS pid, pg_catalog.current_setting('dz23.company_id') AS company`);
      return rows[0] as { pid: number; company: string };
    }, async (decidido) => {
      // Mais do que o limite de transação parada: não há transação para encerrar.
      await esperar(1_500);
      // Transação aberta segura sempre a trava do próprio `virtualxid`; a conexão parada fora de transação só tem a trava pedida.
      const { rows } = await outro.query('SELECT locktype FROM pg_catalog.pg_locks WHERE pid = $1 ORDER BY locktype', [decidido.pid]);
      return { ...decidido, travas: rows.map((row) => row.locktype), livre: await livre('acao') };
    });
    expect(visto).toMatchObject({ company: scope.companyId, travas: ['advisory'], livre: false });
    expect(await livre('acao')).toBe(true);

    const falha = new Error('o terceiro não respondeu');
    await expect(database.withTenantScopeThen(scope, async (_tx, hold) => hold(chave('acao'), 'exclusive'), async () => { throw falha; })).rejects.toBe(falha);
    expect(await livre('acao')).toBe(true);
    await expect(database.withTenantScopeThen(scope, async (_tx, hold) => { await hold(chave('acao'), 'exclusive'); throw falha; }, async () => 'nunca')).rejects.toBe(falha);
    expect(await livre('acao')).toBe(true);
  });

  it('o que não tem volta só acontece com a trava confirmada: conexão perdida antes não faz, e perdida no meio é erro, não "feito"', async () => {
    type Conexao = Client & { processID: number; connection: { stream: { destroy(): void } } };
    const conexoes: Conexao[] = [];
    const real = Client.prototype.query;
    const espia = vi.spyOn(Client.prototype, 'query').mockImplementation(function (this: Client, ...args: unknown[]) {
      conexoes.push(this as Conexao);
      return (real as unknown as (...valores: unknown[]) => unknown).apply(this, args);
    } as never);
    for (const cai of ['nunca', 'antes', 'durante'] as const) {
      let feito = 0;
      const fim = await database.withTenantScopeThen(scope, async (tx, hold) => {
        await hold(chave('confirma'), 'shared');
        return (await tx.execute(sql`SELECT pg_catalog.pg_backend_pid() AS pid`)).rows[0]!.pid as number;
      }, async (pid, whileLocked) => {
        const derrubar = async () => {
          const perdida = conexoes.find((conexao) => conexao.processID === pid)!;
          perdida.connection.stream.destroy();
          await esperar(200);
        };
        if (cai === 'antes') await derrubar();
        return whileLocked(async () => { feito += 1; if (cai === 'durante') await derrubar(); return 'feito'; });
      }).catch((falha: unknown) => normalizeError(falha).code);
      expect([cai, fim, feito]).toEqual([cai, cai === 'nunca' ? 'feito' : 'HELD_LOCK_LOST', cai === 'antes' ? 0 : 1]);
      expect(await livre('confirma')).toBe(true);
    }
    espia.mockRestore();
  });

  it('a empresa com o provedor parado não segura as outras, e quem dela não consegue vaga recebe a resposta certa', { timeout: 60_000 }, async () => {
    let soltar = (): void => undefined;
    const parado = new Promise<void>((resolve) => { soltar = resolve; });
    const acao = (quem: { tenantId: string; companyId: string }, fazer: () => Promise<unknown>) => database.withTenantScopeThen(quem, async () => null, fazer);
    const presas = [acao(scope, () => parado), acao(scope, () => parado)];
    const sem = acao(scope, async () => 'nunca').catch((falha: unknown) => normalizeError(falha));
    expect(await acao({ tenantId: scope.tenantId, companyId: randomUUID() }, async () => 'feito')).toBe('feito');
    expect(await sem).toMatchObject({ statusCode: 503, code: 'EXTERNAL_ACTION_BUSY' });
    soltar();
    await Promise.all(presas);
    expect(await acao(scope, async () => 'feito')).toBe('feito');
  });

  it('muitas ações ao mesmo tempo, cada uma gravando por outra conexão, terminam todas', async () => {
    const feitas = await Promise.all(Array.from({ length: 12 }, (_, indice) => database.withTenantScopeThen(scope,
      async (_tx, hold) => { await hold(chave('junto'), 'shared'); return indice; },
      async (n) => { await esperar(20); return (await database.withTenantScope(scope, (tx) => tx.execute(sql`SELECT ${n}::int AS n`))).rows[0]!.n as number; })));
    expect(feitas).toEqual(Array.from({ length: 12 }, (_, indice) => indice));
  });
});
