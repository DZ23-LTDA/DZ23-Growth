import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F6-B1 — migração 20261221000200_f6_relatorios.sql no Postgres real (banco descartável dz23_f6_b1):
 *   - a empresa B não lê, não atualiza nem grava linha da A (dz23_app, RLS forçado); sem escopo, nada;
 *   - dz23_app sem DELETE/TRUNCATE em nenhuma tabela report_* (42501); UPDATE só nas colunas liberadas;
 *   - só-inserção: dz23_app sem UPDATE nas 4 tabelas de histórico e o gatilho recusa até o dono;
 *   - entrega única por (agendamento, ocorrência, destinatário) → 23505; exportação `pronto` sem sha256 → 23514;
 *     definição de 16 kB + 1 → 23514 (16 kB exatos passam); 21º destinatário da mesma versão → recusado;
 *   - o down/ recusa fora de transação e com linha gravada; ciclo up → down → up numa transação desfeita no fim.
 * Inquilino e empresas SINTETICO só com ids aleatórios (as tabelas report_* não têm FK para companies). Toda transação
 * aberta termina em COMMIT ou ROLLBACK; o afterAll apaga as linhas do inquilino de teste com os gatilhos desligados só nela.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const upSql = read(new URL('20261221000200_f6_relatorios.sql', scriptsDir));
const downSql = read(new URL('down/20261221000200_f6_relatorios.sql', scriptsDir));
const DOWN_MARKER = "SELECT pg_catalog.set_config('dz23.f6_down_xid', pg_catalog.txid_current()::text, true);";

const MUTABLE = ['report_definitions', 'report_saved_views', 'report_exports', 'report_schedules'] as const;
const APPEND_ONLY = ['report_definition_versions', 'report_schedule_recipients', 'report_schedule_events', 'report_deliveries'] as const;
const TABLES = [...MUTABLE, ...APPEND_ONLY];
// Ordem de apagar (filhas antes das mães), igual à do down.
const DELETE_ORDER = ['report_deliveries', 'report_schedule_events', 'report_schedule_recipients', 'report_schedules', 'report_exports', 'report_saved_views',
  'report_definition_versions', 'report_definitions'];

type Scope = { tenantId: string; companyId: string };
type PgError = { code?: string; message?: string };
const SHA = 'a'.repeat(64);
const OTHER_SHA = 'b'.repeat(64);

describeWithDatabase('F6-B1: tabelas dos relatórios (migração 20261221000200, Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  const tenantId = `f6b1-sintetico-${randomUUID()}`;
  const A: Scope = { tenantId, companyId: `empresa-a-sintetico-${randomUUID()}` };
  const B: Scope = { tenantId, companyId: `empresa-b-sintetico-${randomUUID()}` };
  const ids = { definition: '', schedule: '', export: '', delivery: '', view: '' };

  const errorOf = async (promise: Promise<unknown>): Promise<PgError> => {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  };
  const asApp = async <T>(scope: Scope | null, work: () => Promise<T>, commit = false): Promise<T> => {
    await app.query('BEGIN');
    try {
      if (scope) await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      const result = await work();
      await app.query(commit ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      await app.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  };
  const one = async (sql: string, values: unknown[]) => (await app.query<{ id: string }>(sql, values)).rows[0]!.id;

  const insertDefinition = (scope: Scope, definition: unknown = { dataset: 'vendas_itens', measures: ['faturamento'] }, name = 'Vendas por produto SINTETICO') => one(
    `INSERT INTO public.report_definitions (tenant_id, company_id, owner_id, name, dataset_key, definition, version, visibility, created_by)
     VALUES ($1, $2, 'usuario-a', $3, 'vendas_itens', $4::jsonb, 1, 'privada', 'usuario-a') RETURNING id::text AS id`,
    [scope.tenantId, scope.companyId, name, JSON.stringify(definition)]);
  const insertSchedule = (scope: Scope) => one(
    `INSERT INTO public.report_schedules (tenant_id, company_id, owner_id, name, source_kind, report_key, filters, comparison, format, frequency, weekday,
       local_time, time_zone, status, version, created_by)
     VALUES ($1, $2, 'usuario-a', 'Compras da semana SINTETICO', 'biblioteca', 'compras', '{}'::jsonb, 'nenhuma', 'pdf', 'semanal', 1,
       '08:00', 'America/Sao_Paulo', 'aguardando_autorizacao', 1, 'usuario-a') RETURNING id::text AS id`, [scope.tenantId, scope.companyId]);
  const insertExport = (scope: Scope, values: { status?: string; sha256?: string | null; storageKey?: string | null } = {}) => one(
    `INSERT INTO public.report_exports (tenant_id, company_id, requested_by, source_kind, report_key, filters_hash, format, status, row_count, byte_size,
       sha256, storage_key, expires_at, finished_at, created_by)
     VALUES ($1, $2, 'usuario-a', 'biblioteca', 'compras', $3, 'csv', $4, 2, 120, $5, $6, '2026-12-28T12:00:00Z', '2026-12-21T12:00:00Z', 'usuario-a')
     RETURNING id::text AS id`,
    [scope.tenantId, scope.companyId, OTHER_SHA, values.status ?? 'pronto', values.sha256 === undefined ? SHA : values.sha256,
      values.storageKey === undefined ? `tenants/${scope.tenantId}/companies/${scope.companyId}/reports-exports/2026/12/x.csv` : values.storageKey]);
  const insertRecipient = (scope: Scope, scheduleId: string, userId: string, version = 1) => app.query(
    `INSERT INTO public.report_schedule_recipients (tenant_id, company_id, schedule_id, schedule_version, user_id, created_by)
     VALUES ($1, $2, $3, $4, $5, 'usuario-a')`, [scope.tenantId, scope.companyId, scheduleId, version, userId]);
  const insertDelivery = (scope: Scope, scheduleId: string, exportId: string | null, recipient = 'usuario-b') => one(
    `INSERT INTO public.report_deliveries (tenant_id, company_id, schedule_id, schedule_version, occurrence_key, recipient_user_id, status, export_id,
       provider, provider_message_id, body_sha256, created_by)
     VALUES ($1, $2, $3, 1, '2026-12-21T08:00', $4, 'enviada', $5, 'simulador', 'msg-sintetico-1', $6, 'sistema:envios')
     RETURNING id::text AS id`, [scope.tenantId, scope.companyId, scheduleId, recipient, exportId, SHA]);

  const cleanup = async () => {
    await admin.query('BEGIN');
    try {
      for (const table of APPEND_ONLY) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of DELETE_ORDER) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of APPEND_ONLY) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  };

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    // Fixtures da empresa A, gravadas como dz23_app (o caminho do serviço) e confirmadas.
    await asApp(A, async () => {
      ids.definition = await insertDefinition(A);
      await app.query(
        `INSERT INTO public.report_definition_versions (tenant_id, company_id, definition_id, version, dataset_key, definition, created_by)
         VALUES ($1, $2, $3, 1, 'vendas_itens', '{"dataset":"vendas_itens"}'::jsonb, 'usuario-a')`, [A.tenantId, A.companyId, ids.definition]);
      ids.view = await one(
        `INSERT INTO public.report_saved_views (tenant_id, company_id, owner_id, name, target_kind, definition_id, filters, comparison, visibility, created_by)
         VALUES ($1, $2, 'usuario-a', 'Minha visão SINTETICO', 'personalizado', $3, '{"preset":"mes_atual"}'::jsonb, 'periodo_anterior', 'privada', 'usuario-a')
         RETURNING id::text AS id`, [A.tenantId, A.companyId, ids.definition]);
      ids.schedule = await insertSchedule(A);
      await insertRecipient(A, ids.schedule, 'usuario-b');
      await app.query(
        `INSERT INTO public.report_schedule_events (tenant_id, company_id, schedule_id, kind, actor_id, schedule_version, created_by)
         VALUES ($1, $2, $3, 'criado', 'usuario-a', 1, 'usuario-a')`, [A.tenantId, A.companyId, ids.schedule]);
      ids.export = await insertExport(A);
      ids.delivery = await insertDelivery(A, ids.schedule, ids.export);
    }, true);
  });

  afterAll(async () => {
    await app.query('ROLLBACK').catch(() => undefined);
    await admin.query('ROLLBACK').catch(() => undefined);
    await cleanup();
    await app.end();
    await admin.end();
  });

  it('a empresa B não lê, não atualiza nem grava linha da A; sem escopo de empresa, nada', async () => {
    for (const table of TABLES) {
      expect(await asApp(A, async () => (await app.query(`SELECT 1 FROM public.${table} WHERE tenant_id = $1`, [tenantId])).rowCount), table).toBe(1);
      expect(await asApp(B, async () => (await app.query(`SELECT 1 FROM public.${table}`)).rowCount), table).toBe(0);
      expect(await asApp(null, async () => (await app.query(`SELECT 1 FROM public.${table}`)).rowCount), table).toBe(0);
    }
    expect(await asApp(B, async () => (await app.query("UPDATE public.report_definitions SET name = 'Invadido' WHERE id = $1", [ids.definition])).rowCount)).toBe(0);
    expect(await asApp(B, async () => (await app.query("UPDATE public.report_exports SET status = 'expirado' WHERE id = $1", [ids.export])).rowCount)).toBe(0);
    // B tentando gravar com o escopo da A (e A tentando gravar na B): a política recusa.
    expect((await errorOf(asApp(B, () => insertDefinition(A, undefined, 'Forjada SINTETICO')))).code).toBe('42501');
    expect((await errorOf(asApp(A, () => insertSchedule(B)))).code).toBe('42501');
    expect((await errorOf(asApp(B, () => insertRecipient(A, ids.schedule, 'usuario-c')))).code).toBe('42501');
    // A atualizando a própria linha: aceita (e desfeita).
    expect(await asApp(A, async () => (await app.query("UPDATE public.report_definitions SET name = 'Renomeada SINTETICO', version = 2 WHERE id = $1", [ids.definition])).rowCount)).toBe(1);
  });

  it('dz23_app não apaga nem trunca nenhuma tabela report_* (42501); UPDATE só nas colunas liberadas', async () => {
    for (const table of TABLES) {
      expect((await errorOf(asApp(A, () => app.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId])))).code, `DELETE ${table}`).toBe('42501');
      expect((await errorOf(asApp(A, () => app.query(`TRUNCATE public.${table}`)))).code, `TRUNCATE ${table}`).toBe('42501');
    }
    for (const statement of [
      "UPDATE public.report_definitions SET owner_id = 'usuario-x' WHERE id = $1",
      "UPDATE public.report_definitions SET company_id = 'outra' WHERE id = $1",
      "UPDATE public.report_saved_views SET definition_id = NULL WHERE id = $1",
      "UPDATE public.report_exports SET requested_by = 'usuario-x' WHERE id = $1",
      "UPDATE public.report_schedules SET report_key = 'dre' WHERE id = $1",
      "UPDATE public.report_schedules SET created_by = 'usuario-x' WHERE id = $1",
    ]) {
      const id = statement.includes('report_saved_views') ? ids.view : statement.includes('report_exports') ? ids.export
        : statement.includes('report_schedules') ? ids.schedule : ids.definition;
      expect((await errorOf(asApp(A, () => app.query(statement, [id])))).code, statement).toBe('42501');
    }
  });

  it('só-inserção: dz23_app sem UPDATE nas 4 tabelas de histórico e o gatilho recusa até o dono (UPDATE, DELETE e TRUNCATE)', async () => {
    for (const table of APPEND_ONLY) {
      expect((await errorOf(asApp(A, () => app.query(`UPDATE public.${table} SET created_by = created_by WHERE tenant_id = $1`, [tenantId])))).code, table).toBe('42501');
    }
    await admin.query('BEGIN');
    try {
      for (const table of APPEND_ONLY) {
        for (const statement of [`UPDATE public.${table} SET created_by = created_by WHERE tenant_id = $1`, `DELETE FROM public.${table} WHERE tenant_id = $1`]) {
          await admin.query('SAVEPOINT tentativa');
          const refused = await errorOf(admin.query(statement, [tenantId]));
          expect(refused, statement).toMatchObject({ code: '42501' });
          expect(refused.message, statement).toContain('DZ23_REPORTS_APPEND_ONLY');
          await admin.query('ROLLBACK TO SAVEPOINT tentativa');
        }
        await admin.query('SAVEPOINT truncar');
        expect((await errorOf(admin.query(`TRUNCATE public.${table} CASCADE`))).message, table).toContain('DZ23_REPORTS_APPEND_ONLY');
        await admin.query('ROLLBACK TO SAVEPOINT truncar');
      }
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('segunda entrega da mesma (agendamento, ocorrência, destinatário) → 23505; outro destinatário entra', async () => {
    expect((await errorOf(asApp(A, () => insertDelivery(A, ids.schedule, ids.export)))).code).toBe('23505');
    expect((await errorOf(asApp(A, () => insertDelivery(A, ids.schedule, null)))).code).toBe('23505');
    expect(await asApp(A, () => insertDelivery(A, ids.schedule, null, 'usuario-c'))).toMatch(/^[0-9a-f-]{36}$/u);
  });

  it('exportação: pronto sem sha256 → 23514; chave do objeto de outra empresa → 23514; pendente sem arquivo entra', async () => {
    expect((await errorOf(asApp(A, () => insertExport(A, { sha256: null })))).code).toBe('23514');
    expect((await errorOf(asApp(A, () => insertExport(A, { storageKey: null })))).code).toBe('23514');
    const foreignKey = `tenants/${B.tenantId}/companies/${B.companyId}/reports-exports/2026/12/x.csv`;
    expect((await errorOf(asApp(A, () => insertExport(A, { storageKey: foreignKey })))).code).toBe('23514');
    expect(await asApp(A, () => insertExport(A, { status: 'pendente', sha256: null, storageKey: null }))).toMatch(/^[0-9a-f-]{36}$/u);
    // Tornar pronta sem o hash, depois de criada: o banco recusa também no UPDATE.
    expect((await errorOf(asApp(A, async () => {
      const id = await insertExport(A, { status: 'pendente', sha256: null, storageKey: null });
      await app.query("UPDATE public.report_exports SET status = 'pronto' WHERE id = $1", [id]);
    }))).code).toBe('23514');
  });

  it('definição: 16 kB exatos passam; 16 kB + 1 → 23514 (na definição e na versão); JSON que não é objeto → 23514', async () => {
    const definitionOf = async (bytes: number) => {
      const definition = { k: 'x'.repeat(bytes - 9) };
      const measured = (await admin.query<{ n: number }>('SELECT octet_length($1::jsonb::text)::int AS n', [JSON.stringify(definition)])).rows[0]!.n;
      expect(measured).toBe(bytes);
      return definition;
    };
    expect(await asApp(A, async () => insertDefinition(A, await definitionOf(16_384), 'Limite SINTETICO'))).toMatch(/^[0-9a-f-]{36}$/u);
    expect((await errorOf(asApp(A, async () => insertDefinition(A, await definitionOf(16_385), 'Grande demais SINTETICO')))).code).toBe('23514');
    const oversized = JSON.stringify(await definitionOf(16_385));
    expect((await errorOf(asApp(A, () => app.query(
      `INSERT INTO public.report_definition_versions (tenant_id, company_id, definition_id, version, dataset_key, definition, created_by)
       VALUES ($1, $2, $3, 2, 'vendas_itens', $4::jsonb, 'usuario-a')`, [A.tenantId, A.companyId, ids.definition, oversized])))).code).toBe('23514');
    expect((await errorOf(asApp(A, () => insertDefinition(A, ['lista'], 'Lista SINTETICO')))).code).toBe('23514');
    // Nome repetido do mesmo dono (sem diferenciar maiúsculas), ativo → 23505.
    expect((await errorOf(asApp(A, () => insertDefinition(A, undefined, 'VENDAS POR PRODUTO sintetico')))).code).toBe('23505');
  });

  it('destinatários: 20 por versão entram, o 21º é recusado; a versão seguinte tem a sua própria lista', async () => {
    await asApp(A, async () => {
      // A fixture já tem 1 destinatário na versão 1: mais 19 completam 20.
      for (let index = 2; index <= 20; index += 1) await insertRecipient(A, ids.schedule, `usuario-${index}`);
      expect((await app.query('SELECT count(*)::int AS n FROM public.report_schedule_recipients WHERE schedule_id = $1 AND schedule_version = 1', [ids.schedule])).rows[0].n).toBe(20);
      await app.query('SAVEPOINT vinte_e_um');
      const refused = await errorOf(insertRecipient(A, ids.schedule, 'usuario-21'));
      expect(refused.code).toBe('23514');
      expect(refused.message).toContain('DZ23_REPORT_SCHEDULE_RECIPIENTS_LIMIT');
      await app.query('ROLLBACK TO SAVEPOINT vinte_e_um');
      await insertRecipient(A, ids.schedule, 'usuario-1', 2);
      // Mesmo destinatário duas vezes na mesma versão (abaixo do limite) → 23505.
      await app.query('SAVEPOINT repetido');
      expect((await errorOf(insertRecipient(A, ids.schedule, 'usuario-1', 2))).code).toBe('23505');
      await app.query('ROLLBACK TO SAVEPOINT repetido');
      for (let index = 2; index <= 20; index += 1) await insertRecipient(A, ids.schedule, `usuario-${index}`, 2);
      expect((await app.query('SELECT count(*)::int AS n FROM public.report_schedule_recipients WHERE schedule_id = $1 AND schedule_version = 2', [ids.schedule])).rows[0].n).toBe(20);
    });
  });

  it('regras de coerência: visão com as duas fontes, agendamento semanal sem dia, ativo sem autorização e ocorrência fora do formato → 23514', async () => {
    expect((await errorOf(asApp(A, () => app.query(
      `INSERT INTO public.report_saved_views (tenant_id, company_id, owner_id, name, target_kind, report_key, definition_id, filters, comparison, visibility, created_by)
       VALUES ($1, $2, 'usuario-a', 'Ambígua SINTETICO', 'biblioteca', 'compras', $3, '{}'::jsonb, 'nenhuma', 'privada', 'usuario-a')`,
      [A.tenantId, A.companyId, ids.definition])))).code).toBe('23514');
    expect((await errorOf(asApp(A, () => app.query("UPDATE public.report_schedules SET weekday = NULL WHERE id = $1", [ids.schedule])))).code).toBe('23514');
    expect((await errorOf(asApp(A, () => app.query("UPDATE public.report_schedules SET status = 'ativo' WHERE id = $1", [ids.schedule])))).code).toBe('23514');
    expect(await asApp(A, async () => (await app.query(
      `UPDATE public.report_schedules SET status = 'ativo', authorization_hash = $2, authorized_by = 'usuario-a', authorized_at = now(),
         next_occurrence_at = '2026-12-28T11:00:00Z' WHERE id = $1`, [ids.schedule, SHA])).rowCount)).toBe(1);
    expect((await errorOf(asApp(A, () => app.query(
      `INSERT INTO public.report_deliveries (tenant_id, company_id, schedule_id, schedule_version, occurrence_key, recipient_user_id, status, reason, created_by)
       VALUES ($1, $2, $3, 1, '21/12/2026 08:00', 'usuario-d', 'pulada', 'sem_acesso', 'sistema:envios')`, [A.tenantId, A.companyId, ids.schedule])))).code).toBe('23514');
    // Entrega pulada sem motivo → 23514; com motivo entra.
    expect((await errorOf(asApp(A, () => app.query(
      `INSERT INTO public.report_deliveries (tenant_id, company_id, schedule_id, schedule_version, occurrence_key, recipient_user_id, status, created_by)
       VALUES ($1, $2, $3, 1, '2026-12-28T08:00', 'usuario-d', 'pulada', 'sistema:envios')`, [A.tenantId, A.companyId, ids.schedule])))).code).toBe('23514');
  });

  it('o down recusa fora de transação e com linha gravada; ciclo up → down → up desfeito no fim', async () => {
    // psql sem BEGIN: o marcador numa transação (confirmada) e o resto noutra → recusa antes de mudar qualquer coisa.
    const at = downSql.indexOf(DOWN_MARKER);
    expect(at).toBeGreaterThan(0);
    await admin.query(downSql.slice(0, at + DOWN_MARKER.length));
    const outside = await errorOf(admin.query(downSql.slice(at + DOWN_MARKER.length)));
    expect(outside.message).toBe('DZ23_F6_RELATORIOS_DOWN_NOT_IN_TRANSACTION');
    expect((await admin.query("SELECT to_regclass('public.report_definitions')::text AS t")).rows[0].t).toBe('report_definitions');
    await admin.query('BEGIN');
    try {
      await admin.query('SAVEPOINT recusa');
      const refused = await errorOf(admin.query(downSql));
      expect(refused.message).toMatch(/^DZ23_F6_RELATORIOS_DOWN_COM_DADOS:/u);
      await admin.query('ROLLBACK TO SAVEPOINT recusa');
      for (const table of APPEND_ONLY) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of DELETE_ORDER) await admin.query(`DELETE FROM public.${table}`);
      for (const table of APPEND_ONLY) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      // F6-E1: as reservas da entrega (20261222000500) dependem destas tabelas: o down delas roda antes, como na ordem reversa.
      await admin.query(read(new URL('down/20261222000500_f6_reservas_entrega.sql', scriptsDir)));
      await admin.query(downSql);
      for (const table of TABLES) expect((await admin.query('SELECT to_regclass($1) AS t', [`public.${table}`])).rows[0].t, table).toBeNull();
      for (const fn of ['dz23_private.report_reject_mutation()', 'dz23_private.report_schedule_recipients_limit()']) {
        expect((await admin.query('SELECT to_regprocedure($1) AS f', [fn])).rows[0].f, fn).toBeNull();
      }
      await admin.query(upSql);
      for (const table of TABLES) {
        expect((await admin.query('SELECT relrowsecurity AS r, relforcerowsecurity AS f FROM pg_class WHERE oid = $1::regclass', [`public.${table}`])).rows[0], table)
          .toEqual({ r: true, f: true });
      }
      expect((await admin.query("SELECT count(*)::int AS n FROM pg_policy WHERE polrelid::regclass::text LIKE 'report\\_%'")).rows[0].n).toBe(TABLES.length * 3 + MUTABLE.length);
      expect((await admin.query("SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid::regclass::text LIKE 'report\\_%' AND NOT tgisinternal")).rows[0].n).toBe(APPEND_ONLY.length * 2 + 1);
    } finally {
      await admin.query('ROLLBACK');
    }
    // Desfeito: as fixtures da A continuam.
    expect(await asApp(A, async () => (await app.query('SELECT 1 FROM public.report_deliveries WHERE id = $1', [ids.delivery])).rowCount)).toBe(1);
  });
});
