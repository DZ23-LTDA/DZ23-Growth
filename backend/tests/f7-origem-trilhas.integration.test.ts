import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { runWithAuditOrigin } from '../api/src/audit-trail/audit-origin.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { outsideReadOnly, runReadOnly } from '../api/src/database/read-only.js';
import { fiscalAuditEvents } from '../api/src/fiscal-focus/fiscal-focus.schema.js';
import { DrizzleInboxRepository } from '../api/src/inbox/drizzle-inbox.repository.js';
import { validEnv } from './helpers/env.js';
import { inScope } from './helpers/f7-acoes-previa.js';
import { redoOutsideSends, undoOutsideSends } from './helpers/f7-envios-migracoes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AuditOrigin } from '../api/src/audit-trail/audit-origin.js';
import type { Scope } from './helpers/f7-acoes-previa.js';

/*
 * F7-FIX-SEG-2 no Postgres real (papel da aplicação, RLS forçado; em sequência, o pool devolve sempre a mesma conexão): a origem "feito pela IA X" em todas as trilhas, e a
 * consulta despachada que não consegue gravar. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const up = readFileSync(new URL('20270101001820_f7_origem_trilhas.sql', scripts), 'utf8');
const down = readFileSync(new URL('down/20270101001820_f7_origem_trilhas.sql', scripts), 'utf8');
const TRAILS = ['inbox_audit_events', 'fiscal_audit_events', 'oauth_audit_events'] as const;
const VIA = 'via_connection_id::text AS c, via_client_name AS n, via_function_key AS f, via_operation_id::text AS o';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describeWithDatabase('F7-FIX-SEG-2: origem nas trilhas e consulta que não grava', () => {
  const tenantId = randomUUID();
  const [A, B]: [Scope, Scope] = [{ tenantId, companyId: randomUUID() }, { tenantId, companyId: randomUUID() }];
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;

  const rows = (text: string, values: unknown[] = [], scope = A) => inScope(admin, scope, async () => (await admin.query<Record<string, unknown>>(text, values)).rows);
  const run = (statement: string, scope = A) => database.withTenantScope(scope, async (tx) => (await tx.execute(sql.raw(statement))).rows);
  const codeOf = (work: Promise<unknown>) => work.then(() => 'NENHUM_ERRO', (error: { code?: string; cause?: { code?: string } }) => error.cause?.code ?? error.code ?? String(error));
  const origin = (over: Partial<AuditOrigin> = {}): AuditOrigin => ({ connectionId: randomUUID(), clientName: 'Assistente SINTETICO', functionKey: 'sintetico.criar', operationId: randomUUID(), ...over });
  const as = <T>(from: AuditOrigin, work: () => Promise<T>) => runWithAuditOrigin(async (mark) => { mark(from); return work(); });

  /** Um evento em cada trilha, pelos mesmos comandos dos repositórios: nenhum deles fala da origem. */
  const inbox = async (name: string) => {
    const queueId = randomUUID();
    await new DrizzleInboxRepository(database).createQueue(
      { ...A, id: queueId, name, routingMode: 'manual', maxConcurrentPerAgent: 1, timezone: 'America/Manaus', active: true },
      { ...A, id: randomUUID(), actorId: 'ana', action: `prova.${name}`, metadata: { queueId }, createdAt: new Date() },
    );
  };
  const fiscal = (reference: string) => database.withTenantScope(A, async (tx) => { await tx.insert(fiscalAuditEvents).values({ ...A, actorId: 'ana', type: 'nfe', reference, operation: 'issue', outcome: 'success', occurredAt: new Date() }); });
  const oauth = (client: string) => run(`INSERT INTO public.oauth_audit_events (id, tenant_id, company_id, action, outcome, client_id, user_id, request_id, created_by) VALUES (gen_random_uuid(), '${A.tenantId}', '${A.companyId}', 'cliente_cadastrado', 'sucesso', '${client}', 'ana', 'pedido', 'ana')`);
  const written = async (name: string) => ({
    inbox: await rows(`SELECT ${VIA} FROM public.inbox_audit_events WHERE action = $1`, [`prova.${name}`]),
    fiscal: await rows(`SELECT ${VIA} FROM public.fiscal_audit_events WHERE reference = $1`, [name]),
    oauth: await rows(`SELECT ${VIA} FROM public.oauth_audit_events WHERE client_id = $1`, [name]),
  });
  const all = async (name: string) => { await inbox(name); await fiscal(name); await oauth(name); };

  beforeAll(async () => {
    await admin.connect();
    await inScope(admin, A, async () => { await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1::uuid, $1::text, 'SINTETICO', 'active')", [tenantId]); });
    for (const scope of [A, B]) await inScope(admin, scope, async () => { await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status, timezone) VALUES ($1::uuid, $2, $1::text, 'SINTETICO', 'active', 'America/Manaus')", [scope.companyId, tenantId]); });
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '2', DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
  });
  afterAll(async () => {
    await admin.query('ROLLBACK').catch(() => undefined);
    for (const table of [...TRAILS, 'audit_trail', 'inbox_queues', 'companies']) {
      for (const scope of [A, B]) {
        await rows(`ALTER TABLE public.${table} DISABLE TRIGGER USER`, [], scope).catch(() => undefined);
        await rows(`DELETE FROM public.${table} WHERE tenant_id::text = $1`, [tenantId], scope).catch(() => undefined);
        await rows(`ALTER TABLE public.${table} ENABLE TRIGGER USER`, [], scope).catch(() => undefined);
      }
    }
    await rows('DELETE FROM public.tenants WHERE id = $1::uuid', [tenantId]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('SEG2-3: atendimento, fiscal e OAuth dizem por qual conexão veio; a pessoa na tela não leva origem, nem na mesma conexão do banco', async () => {
    const from = origin();
    const via = [{ c: from.connectionId, n: from.clientName, f: from.functionKey, o: from.operationId }];
    const nobody = [{ c: null, n: null, f: null, o: null }];
    await all('antes');
    await as(from, () => all('pela-ia'));
    await all('depois');
    expect(await written('pela-ia')).toEqual({ inbox: via, fiscal: via, oauth: via });
    for (const name of ['antes', 'depois']) expect(await written(name), name).toEqual({ inbox: nobody, fiscal: nobody, oauth: nobody });
    // Sem operação (consulta com trilha) e com aspas no nome.
    const quoted = origin({ clientName: `D'Ávila "IA"; DROP`, operationId: null });
    await as(quoted, () => all('sem-operacao'));
    expect((await written('sem-operacao')).fiscal).toEqual([{ c: quoted.connectionId, n: quoted.clientName, f: quoted.functionKey, o: null }]);
    // A leitura do atendimento mostra a origem.
    const events = await new DrizzleInboxRepository(database).listAudit(A, { limit: 50 });
    expect(events.find((event) => event.action === 'prova.pela-ia')).toMatchObject({ actorId: 'ana', via: from });
    expect(events.find((event) => event.action === 'prova.antes')).not.toHaveProperty('via');
  });

  it('a origem não muda depois, não vem pela metade e não atravessa empresa', async () => {
    for (const table of TRAILS) {
      for (const change of ['via_connection_id = NULL', "via_client_name = 'outro'", "via_function_key = 'x'", 'via_operation_id = NULL']) expect(await codeOf(run(`UPDATE public.${table} SET ${change}`)), `${table} ${change}`).toBe('42501');
      expect(await codeOf(run(`DELETE FROM public.${table}`)), table).toBe('42501');
      expect(await codeOf(run(`TRUNCATE public.${table}`)), table).toBe('42501');
      // Nem quem migra altera: o gatilho recusa.
      expect(await codeOf(rows(`UPDATE public.${table} SET via_client_name = 'outro' WHERE via_client_name IS NOT NULL`)), table).not.toBe('NENHUM_ERRO');
      expect(await run(`SELECT 1 FROM public.${table}`, B), table).toEqual([]);
    }
    for (const [columns, values] of [['via_connection_id', 'gen_random_uuid()'], ['via_client_name', "'x'"], ['via_operation_id', 'gen_random_uuid()'], ['via_connection_id, via_client_name, via_function_key', "gen_random_uuid(), '', 'x'"]] as const) {
      expect(await codeOf(run(`INSERT INTO public.inbox_audit_events (tenant_id, company_id, actor_id, action, ${columns}) VALUES ('${A.tenantId}', '${A.companyId}', 'ana', 'prova.meia', ${values})`)), columns).toBe('23514');
    }
  });

  it('SEG2-2: enquanto a consulta roda, nada grava: escopo, comando solto, cliente guardado antes, transação, ponto de retorno e trava de linha', async () => {
    const kept = database.getClient();
    const insert = `INSERT INTO public.audit_trail (id, tenant_id, company_id, actor_id, actor_kind, action, resource, summary) VALUES (gen_random_uuid(), '${A.tenantId}', '${A.companyId}', 'ana', 'user', 'prova.leitura', 'x', 'SINTETICO')`;
    const attempts: Record<string, () => Promise<unknown>> = {
      escopo: () => run(insert),
      mudanca: () => run("UPDATE public.companies SET name = 'mudou'"),
      exclusao: () => run('DELETE FROM public.companies'),
      'gravação dentro da leitura': () => run("WITH x AS (UPDATE public.companies SET name = 'mudou' RETURNING id) SELECT id FROM x"),
      solto: () => kept.execute(sql.raw(insert)),
      guardado: () => kept.transaction(async (tx) => { await tx.execute(sql.raw(insert)); }),
      retorno: () => kept.transaction(async (tx) => { await tx.transaction(async (inner) => { await inner.execute(sql.raw(insert)); }); }),
      nivel: () => kept.transaction(async (tx) => { await tx.execute(sql.raw(insert)); }, { isolationLevel: 'repeatable read', accessMode: 'read only' }),
    };
    for (const [name, attempt] of Object.entries(attempts)) {
      const blocked = await runReadOnly('estrito', async (report) => { expect(await codeOf(attempt()), name).toBe('25006'); return report.blocked; });
      expect(blocked, name).toHaveLength(1);
      expect(blocked[0], name).toMatch(/^(?:INSERT|UPDATE|DELETE|WITH)/u);
    }
    // Ler continua podendo, e gravar volta a poder logo depois, na mesma conexão.
    expect(await runReadOnly('estrito', async (report) => [(await run('SELECT name FROM public.companies'))[0], report.blocked])).toEqual([{ name: 'SINTETICO' }, []]);
    expect(await codeOf(run(insert))).toBe('NENHUM_ERRO');
    expect(await rows("SELECT count(*)::int AS n FROM public.audit_trail WHERE action = 'prova.leitura'")).toEqual([{ n: 1 }]);
    // A leitura que trava linha lê sem travar, e o texto do fim do comando não engana.
    for (const lock of ['FOR UPDATE', 'for share of c', 'FOR NO KEY UPDATE OF c NOWAIT', 'FOR UPDATE SKIP LOCKED;']) expect(await runReadOnly('estrito', async (report) => [await run(`SELECT c.name FROM public.companies c ${lock}`), report.blocked]), lock).toEqual([[{ name: 'SINTETICO' }], []]);
    expect(await runReadOnly('estrito', () => run("SELECT 'x for update' AS t"))).toEqual([{ t: 'x for update' }]);
    // Trabalho do servidor que o pedido só acordou não herda nada.
    expect(await runReadOnly('estrito', () => outsideReadOnly(() => codeOf(run(insert))))).toBe('NENHUM_ERRO');
  });

  it('SEG2-2: consulta com trilha obrigatória grava a trilha e mais nada; se tentar o resto, tudo é desfeito', async () => {
    const trail = (action: string) => `INSERT INTO public.audit_trail (id, tenant_id, company_id, actor_id, actor_kind, action, resource, summary) VALUES (gen_random_uuid(), '${A.tenantId}', '${A.companyId}', 'ana', 'user', '${action}', 'x', 'SINTETICO')`;
    const count = async (action: string) => (await rows('SELECT count(*)::int AS n FROM public.audit_trail WHERE action = $1', [action]))[0]!.n;
    // A mesma conexão já gravou em outra tabela antes: isso não conta contra a consulta.
    await run("UPDATE public.companies SET name = 'SINTETICO'");
    expect(await runReadOnly('trilha', async (report) => [await codeOf(run(trail('prova.so-trilha'))), report.blocked])).toEqual(['NENHUM_ERRO', []]);
    expect(await count('prova.so-trilha')).toBe(1);
    const both = () => database.withTenantScope(A, async (tx) => { await tx.execute(sql.raw(trail('prova.com-resto'))); await tx.execute(sql.raw("UPDATE public.companies SET name = 'mudou'")); });
    expect(await runReadOnly('trilha', async (report) => [await codeOf(both()), report.blocked])).toEqual(['25006', ['gravou em public.companies']]);
    expect(await count('prova.com-resto')).toBe(0);
    expect(await rows('SELECT name FROM public.companies WHERE id = $1::uuid', [A.companyId])).toEqual([{ name: 'SINTETICO' }]);
  });

  it('o down recusa com origem gravada e fora de transação; sem dado, desce e sobe igual', async () => {
    const names = [...TRAILS, 'audit_trail'].map((name) => `public.${name}`);
    const shape = async () => (await admin.query("SELECT table_name, column_name, data_type, column_default FROM information_schema.columns WHERE table_schema = 'public' AND 'public.' || table_name = ANY($1) ORDER BY 1, 2", [names])).rows
      .concat((await admin.query('SELECT conname, convalidated, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = ANY($1::regclass[]) ORDER BY 1', [names])).rows)
      .concat((await admin.query('SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = ANY($1::regclass[]) ORDER BY 1', [names])).rows)
      .concat((await admin.query('SELECT tgname, tgenabled FROM pg_trigger WHERE tgrelid = ANY($1::regclass[]) AND NOT tgisinternal ORDER BY 1', [names])).rows)
      .concat((await admin.query("SELECT table_name, column_name, privilege_type, grantee FROM information_schema.column_privileges WHERE 'public.' || table_name = ANY($1 || ARRAY['public.connection_daily_usage']) ORDER BY 1, 2, 3, 4", [names])).rows)
      .concat((await admin.query("SELECT prosrc FROM pg_proc WHERE oid = 'dz23_private.connection_daily_usage_guard'::regproc")).rows);
    await expect(admin.query(down.slice(down.indexOf('DO $f7seg2_down$'), down.indexOf('ALTER TABLE public.audit_trail')))).rejects.toThrow(/DOWN_NOT_IN_TRANSACTION/u);
    await admin.query('BEGIN');
    try { await expect(admin.query(down)).rejects.toThrow(/ORIGEM_DOWN_COM_DADOS:trilhas=[1-9]/u); } finally { await admin.query('ROLLBACK'); }
    await admin.query('BEGIN');
    try {
      for (const name of names) {
        await admin.query(`ALTER TABLE ${name} DISABLE TRIGGER USER`);
        await admin.query(`ALTER TABLE ${name} NO FORCE ROW LEVEL SECURITY`);
        await admin.query(`DELETE FROM ${name} WHERE via_connection_id IS NOT NULL`);
        await admin.query(`ALTER TABLE ${name} FORCE ROW LEVEL SECURITY`);
        await admin.query(`ALTER TABLE ${name} ENABLE TRIGGER USER`);
      }
      const before = await shape();
      await undoOutsideSends(admin);
      await admin.query(down);
      expect(await shape()).not.toEqual(before);
      await admin.query(up);
      await redoOutsideSends(admin);
      expect(await shape()).toEqual(before);
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
