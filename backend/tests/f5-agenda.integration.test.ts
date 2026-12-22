import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { AppointmentError, createAppointmentService, postgresAppointmentBackend } from '../api/src/appointments/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { appointmentScopeFor } from '../api/src/plugins/appointments.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AppointmentContext, CreateAppointmentInput } from '../api/src/appointments/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';

/*
 * F5-E2 no Postgres real (migração 20261213000400_f5_agenda.sql), banco descartável dz23_f5_e2, como dz23_app:
 *   - conflito de horário recusado PELO BANCO (exclusão appointments_professional_no_overlap): duas conexões gravando o
 *     mesmo horário ao mesmo tempo — a segunda ESPERA a trava da primeira e recebe 23P01; pelo serviço, N criações
 *     simultâneas: uma passa e as outras recebem 409 APPOINTMENT_PROFESSIONAL_CONFLICT (erro de domínio, nunca 500);
 *   - bordas: encostado passa; cancelado/falta não ocupam; outro profissional passa; remarcar para o próprio horário;
 *   - expediente no fuso do estabelecimento (Manaus), fora do expediente → 422, timestamptz ↔ instante ISO exato;
 *   - idempotência da criação (também com chamadas simultâneas da mesma chave);
 *   - "só os seus" e isolamento: empresa B não lê nem grava agenda da A; só-inserção nas chaves; sem DELETE;
 *   - leitura em ordem total (duas linhas no mesmo instante voltam na mesma ordem);
 *   - backfill do JSON antigo (função da L1) converte e lista o que não converteu, sem tocar o JSON;
 *   - down recusa com dado do caminho novo; ciclo up → down → up numa transação desfeita no fim.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-f5e2-${randomUUID()}`;
const scopeA = { tenantId, companyId: `company-a-${randomUUID()}` };
const scopeB = { tenantId, companyId: `company-b-${randomUUID()}` };
const customerA = randomUUID();
const orderA = randomUUID();

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
// Junção F5 onda 2: arquivo ausente falha alto (antes virava '' e o ciclo rodava uma migração vazia).
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const upSql = read(new URL('20261213000400_f5_agenda.sql', scriptsDir));
const downSql = read(new URL('down/20261213000400_f5_agenda.sql', scriptsDir));
const TABLES = ['appointment_requests', 'professional_time_off', 'professional_working_hours', 'appointments'];

type PgError = { code?: string; message?: string; hint?: string; constraint?: string };

describeWithDatabase('F5-E2: agenda tipada no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  const appA = new Client({ connectionString: appUrl });
  const appB = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  const clock = { now: () => new Date('2026-12-13T12:00:00.000Z') };
  let service: ReturnType<typeof createAppointmentService>;
  let keySeq = 0;
  const key = (label: string) => `chave-f5e2-${label}-${++keySeq}-${randomUUID().slice(0, 8)}`;
  // Cada caso usa um profissional próprio: os horários não se cruzam entre casos.
  const member = async (id: string) => {
    for (const scope of [scopeA, scopeB]) {
      await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'operator', 'active')",
        [randomUUID(), scope.tenantId, scope.companyId, id]);
    }
    return id;
  };
  // Pessoa ativa das duas empresas (a regra do profissional, como a do técnico da OS — FIX-F5-O1).
  const professional = (label: string) => member(`prof-${label}-${randomUUID().slice(0, 8)}`);
  const ctx = (actor = 'atendente-1', options: { ownOnly?: boolean; scope?: typeof scopeA } = {}): AppointmentContext => ({
    ...(options.scope ?? scopeA), actorId: actor, requestId: 'req-f5e2', ownOnly: options.ownOnly ?? false, unitIds: null, audit: async () => undefined,
  });
  const input = (overrides: Partial<CreateAppointmentInput> = {}): CreateAppointmentInput => ({
    professionalMemberId: 'prof-sem-nome', startsAt: '2026-12-14T12:00:00.000Z', durationMin: 60, type: 'servico', title: 'Atendimento SINTETICO', ...overrides,
  });

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    await appA.connect();
    await appB.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    service = createAppointmentService({ backend: postgresAppointmentBackend(database), clock });
    for (const id of ['tecnico-1', 'tecnico-2', 'tecnico-9', 'ordem-a', 'ordem-b', 'ordem-c']) await member(id);
    await asApp(scopeA, async () => {
      await app.query(
        "INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by) VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Cliente SINTETICO F5-E2', 'dono-1', 'dono-1', 'dono-1')",
        [customerA, scopeA.tenantId, scopeA.companyId],
      );
      await app.query(
        "INSERT INTO public.service_orders (id, tenant_id, company_id, number, sequence_number, customer_party_id, technician_member_id, reported_issue, created_by) VALUES ($1, $2, $3, 'OS-000001', 1, $4, 'tecnico-1', 'Defeito SINTETICO', 'dono-1')",
        [orderA, scopeA.tenantId, scopeA.companyId, customerA],
      );
    }, true);
  });

  afterAll(async () => {
    await database?.shutdown();
    for (const client of [appB, appA, app, admin]) await client.end();
  });

  async function errorOf(promise: Promise<unknown>): Promise<PgError & { domain?: string; details?: Record<string, unknown> }> {
    try {
      await promise;
    } catch (error) {
      if (error instanceof AppointmentError) return { domain: error.code, details: error.details };
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }

  async function asApp<T>(scope: { tenantId: string; companyId: string }, work: () => Promise<T>, commit = false, client = app): Promise<T> {
    await client.query('BEGIN');
    try {
      await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      const result = await work();
      await client.query(commit ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  }

  const insertSql = `INSERT INTO public.appointments (tenant_id, company_id, professional_member_id, starts_at, ends_at, status, type, title, created_by)
    VALUES ($1, $2, $3, $4::timestamptz, $5::timestamptz, $6, 'servico', 'Direto SINTETICO', 'teste') RETURNING id::text AS id`;
  const insertRow = (client: Client, scope: typeof scopeA, prof: string, start: string, end: string, status = 'agendado') =>
    client.query<{ id: string }>(insertSql, [scope.tenantId, scope.companyId, prof, start, end, status]);

  it('ciclo up → down → up (transação desfeita no fim): o down tira tudo e não toca o JSON antigo nem a exclusão dele', async () => {
    const legacyConstraint = async () => (await admin.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM pg_catalog.pg_constraint WHERE conrelid = 'public.workspace_records'::regclass AND conname = 'ex_workspace_calendar_professional_time'",
    )).rows[0]!.n;
    const tables = async () => (await admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM pg_catalog.pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relname = ANY ($1::text[])`, [TABLES],
    )).rows[0]!.n;
    const functions = async () => (await admin.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM pg_catalog.pg_proc WHERE pronamespace = 'dz23_private'::regnamespace AND proname IN ('f5_appointment_guard', 'f5_appointment_reject_mutation', 'f5_appointments_backfill_legacy')",
    )).rows[0]!.n;
    expect(upSql).not.toBe('');
    expect(await tables()).toBe('4');
    await admin.query('BEGIN');
    try {
      // Esvazia só dentro da transação (o dono desliga o gatilho de só-inserção; tudo volta no ROLLBACK).
      for (const table of TABLES) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      await admin.query(`TRUNCATE ${TABLES.map((table) => `public.${table}`).join(', ')}`);
      await admin.query(downSql);
      expect([await tables(), await functions(), await legacyConstraint()]).toEqual(['0', '0', '1']);
      await admin.query(upSql);
      expect([await tables(), await functions(), await legacyConstraint()]).toEqual(['4', '3', '1']);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('o down recusa com agendamento do caminho novo (DZ23_F5_AGENDA_DOWN_HAS_ROWS)', async () => {
    await admin.query('BEGIN');
    try {
      await insertRow(admin, scopeA, await professional('down'), '2027-01-04T12:00:00Z', '2027-01-04T13:00:00Z');
      const failure = await errorOf(admin.query(downSql));
      expect(failure.message).toContain('DZ23_F5_AGENDA_DOWN_HAS_ROWS');
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('FIX-F5-O2 (item 7): o down conta as chaves de repetição — agendamento convertido e intacto com chave gravada → recusa', async () => {
    await admin.query('BEGIN');
    try {
      // Agendamento convertido do sistema anterior (legacy_record_id, versão 1) — sozinho, o down o deixaria sair; com uma
      // chave de repetição gravada para ele (dado que só existe aqui), recusa. Começa da agenda vazia (só nesta transação,
      // desfeita no fim): o que os outros casos gravaram não entra na conta.
      for (const table of TABLES) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      await admin.query(`TRUNCATE ${TABLES.map((table) => `public.${table}`).join(', ')}`);
      for (const table of TABLES) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      const legacyId = randomUUID();
      const converted = await admin.query<{ id: string }>(`INSERT INTO public.appointments (tenant_id, company_id, professional_member_id, starts_at, ends_at, status, type, title, created_by, legacy_record_id)
        VALUES ($1, $2, $3, '2027-01-05T12:00:00Z', '2027-01-05T13:00:00Z', 'agendado', 'servico', 'Convertido SINTETICO', 'teste', $4::uuid) RETURNING id::text AS id`,
      [scopeA.tenantId, scopeA.companyId, await professional('down-chave'), legacyId]);
      await admin.query("INSERT INTO public.appointment_requests (tenant_id, company_id, key_hash, operation, fingerprint, appointment_id, actor_id) VALUES ($1, $2, $3, 'status', $3, $4::uuid, 'teste')",
        [scopeA.tenantId, scopeA.companyId, 'c'.repeat(64), converted.rows[0]!.id]);
      const failure = await errorOf(admin.query(downSql));
      expect(failure.message).toBe('DZ23_F5_AGENDA_DOWN_HAS_ROWS:1');
    } finally {
      await admin.query('ROLLBACK');
    }
  });
  it('exclusão provada no banco (dz23_app): sobreposto → 23P01; encostado, outro profissional, cancelado e falta passam', async () => {
    const prof = await professional('exclusao');
    await asApp(scopeA, async () => {
      await insertRow(app, scopeA, prof, '2026-12-14T13:00:00Z', '2026-12-14T14:00:00Z');
      await app.query('SAVEPOINT s1');
      const overlap = await errorOf(insertRow(app, scopeA, prof, '2026-12-14T13:30:00Z', '2026-12-14T14:30:00Z'));
      expect([overlap.code, overlap.constraint]).toEqual(['23P01', 'appointments_professional_no_overlap']);
      await app.query('ROLLBACK TO SAVEPOINT s1');
      await insertRow(app, scopeA, prof, '2026-12-14T14:00:00Z', '2026-12-14T15:00:00Z');
      await insertRow(app, scopeA, prof, '2026-12-14T12:00:00Z', '2026-12-14T13:00:00Z');
      await insertRow(app, scopeA, await professional('outro'), '2026-12-14T13:00:00Z', '2026-12-14T14:00:00Z');
      await insertRow(app, scopeA, prof, '2026-12-14T13:00:00Z', '2026-12-14T14:00:00Z', 'cancelado');
      await insertRow(app, scopeA, prof, '2026-12-14T13:15:00Z', '2026-12-14T13:45:00Z', 'faltou');
      // Confirmado também ocupa.
      await app.query('SAVEPOINT s2');
      const confirmed = await errorOf(insertRow(app, scopeA, prof, '2026-12-14T13:10:00Z', '2026-12-14T13:20:00Z', 'confirmado'));
      expect(confirmed.code).toBe('23P01');
      await app.query('ROLLBACK TO SAVEPOINT s2');
      // A MESMA hora na empresa B não conflita (a exclusão é por empresa).
      const b = await errorOf(insertRow(app, scopeB, prof, '2026-12-14T13:00:00Z', '2026-12-14T14:00:00Z'));
      expect(b.code).toBe('42501');
    });
    await asApp(scopeB, () => insertRow(app, scopeB, prof, '2026-12-14T13:00:00Z', '2026-12-14T14:00:00Z'));
  });

  it('duas conexões gravando horários sobrepostos para o mesmo profissional: a segunda espera a trava e recebe 23P01 quando a primeira grava', async () => {
    const prof = await professional('duas-conexoes');
    const pidB = (await appB.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
    for (const client of [appA, appB]) {
      await client.query('BEGIN');
      await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scopeA.tenantId, scopeA.companyId]);
    }
    let waited = false;
    try {
      await insertRow(appA, scopeA, prof, '2026-12-15T12:00:00Z', '2026-12-15T13:00:00Z');
      const second = errorOf(insertRow(appB, scopeA, prof, '2026-12-15T12:30:00Z', '2026-12-15T13:30:00Z'));
      for (let round = 0; round < 100 && !waited; round += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        waited = (await admin.query<{ n: string }>('SELECT count(*)::text AS n FROM pg_catalog.pg_locks WHERE pid = $1 AND NOT granted', [pidB])).rows[0]!.n !== '0';
      }
      await appA.query('COMMIT');
      const failure = await second;
      expect(waited).toBe(true);
      expect([failure.code, failure.constraint]).toEqual(['23P01', 'appointments_professional_no_overlap']);
    } finally {
      await appA.query('ROLLBACK').catch(() => undefined);
      await appB.query('ROLLBACK');
    }
    const count = await asApp(scopeA, async () => (await app.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM public.appointments WHERE professional_member_id = $1', [prof])).rows[0]!.n);
    expect(count).toBe('1');
  });

  it('agendamentos simultâneos concorrentes no mesmo horário pelo serviço: um passa, os outros recebem 409 de domínio com o horário', async () => {
    const prof = await professional('corrida');
    const attempts = await Promise.allSettled(Array.from({ length: 5 }, (_, index) =>
      service.create(ctx(), input({ professionalMemberId: prof, startsAt: `2026-12-16T12:${String(index * 5).padStart(2, '0')}:00.000Z` }), key(`corrida-${index}`))));
    const won = attempts.filter((attempt) => attempt.status === 'fulfilled');
    const lost = attempts.filter((attempt): attempt is PromiseRejectedResult => attempt.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(4);
    const winner = (won[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof service.create>>>).value.appointment;
    for (const failure of lost) {
      expect(failure.reason).toBeInstanceOf(AppointmentError);
      expect((failure.reason as AppointmentError).code).toBe('APPOINTMENT_PROFESSIONAL_CONFLICT');
      expect((failure.reason as AppointmentError).statusCode).toBe(409);
      expect((failure.reason as AppointmentError).details).toEqual({ conflictsWith: { startsAt: winner.startsAt, endsAt: winner.endsAt } });
    }
  });

  it('idempotência da criação no banco, também com a mesma chave em chamadas simultâneas', async () => {
    const prof = await professional('idempotencia');
    const same = key('mesma');
    const results = await Promise.all(Array.from({ length: 4 }, () => service.create(ctx(), input({ professionalMemberId: prof }), same)));
    expect(new Set(results.map((result) => result.appointment.id)).size).toBe(1);
    expect(results.filter((result) => !result.replayed)).toHaveLength(1);
    expect((await errorOf(service.create(ctx(), input({ professionalMemberId: prof, title: 'Outro SINTETICO' }), same))).domain).toBe('APPOINTMENT_IDEMPOTENCY_CONFLICT');
    const requests = await asApp(scopeA, async () => (await app.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM public.appointment_requests WHERE appointment_id = $1::uuid', [results[0]!.appointment.id])).rows[0]!.n);
    expect(requests).toBe('1');
  });

  it('FIX-O19D (T-O18-01): 30 rodadas seguidas de 4 chamadas simultâneas com a mesma chave — 0 falhas, 1 gravação e 3 repetições por rodada', async () => {
    // Tempo limite de consulta curto (3 s): se as chamadas da mesma chave voltarem a disputar o horário pela exclusão (o
    // impasse em laço da junção O18), a presa cai em 57014 aqui, em vez de esperar 10 s.
    const fast = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '3000' })));
    const fastService = createAppointmentService({ backend: postgresAppointmentBackend(fast), clock });
    const failures: string[] = [];
    try {
      for (let round = 1; round <= 30; round += 1) {
        const prof = await professional(`fila-${round}`);
        const same = key(`fila-${round}`);
        const settled = await Promise.allSettled(Array.from({ length: 4 }, () => fastService.create(ctx(), input({ professionalMemberId: prof }), same)));
        const rejected = settled.filter((item): item is PromiseRejectedResult => item.status === 'rejected');
        const results = settled.flatMap((item) => (item.status === 'fulfilled' ? [item.value] : []));
        const ids = new Set(results.map((result) => result.appointment.id));
        const written = results.filter((result) => !result.replayed).length;
        const stored = await asApp(scopeA, async () => (await app.query<{ n: string }>(
          'SELECT count(*)::text AS n FROM public.appointments WHERE professional_member_id = $1', [prof])).rows[0]!.n);
        if (rejected.length > 0 || ids.size !== 1 || written !== 1 || results.length - written !== 3 || stored !== '1') {
          // Código do domínio, ou o SQLSTATE do banco (o drizzle embrulha o erro do pg em `cause`).
          const reasons = rejected.map((item) => {
            if (item.reason instanceof AppointmentError) return item.reason.code;
            const failure = item.reason as PgError & { cause?: PgError };
            return String(failure.code ?? failure.cause?.code ?? 'sem-codigo');
          });
          failures.push(`rodada ${round}: falhas=${rejected.length} [${reasons.join(',')}] ids=${ids.size} gravou=${written} repetiu=${results.length - written} no banco=${stored}`);
        }
      }
    } finally {
      await fast.shutdown();
    }
    expect(failures).toEqual([]);
  }, 180_000);

  it('bordas pelo serviço: encostado passa, cancelado não bloqueia, remarcar para o próprio horário não conflita consigo', async () => {
    const prof = await professional('bordas');
    const first = await service.create(ctx(), input({ professionalMemberId: prof }), key('bordas-1'));
    await expect(service.create(ctx(), input({ professionalMemberId: prof, startsAt: '2026-12-14T13:00:00.000Z' }), key('bordas-2'))).resolves.toMatchObject({ replayed: false });
    expect((await errorOf(service.create(ctx(), input({ professionalMemberId: prof, startsAt: '2026-12-14T12:59:00.000Z' }), key('bordas-3')))).domain).toBe('APPOINTMENT_PROFESSIONAL_CONFLICT');
    const same = await service.reschedule(ctx(), first.appointment.id, { startsAt: '2026-12-14T12:00:00.000Z', durationMin: 60 }, 1);
    expect(same.appointment.version).toBe(2);
    await service.setStatus(ctx(), first.appointment.id, 'cancelado');
    await expect(service.create(ctx(), input({ professionalMemberId: prof, startsAt: '2026-12-14T12:00:00.000Z' }), key('bordas-4'))).resolves.toMatchObject({ replayed: false });
    // O banco também recusa mudar um agendamento final, versão que não sobe e transição proibida.
    const guard = await asApp(scopeA, async () => {
      const final = await errorOf(app.query("UPDATE public.appointments SET status = 'agendado', version = version + 1 WHERE id = $1::uuid", [first.appointment.id]));
      return final;
    });
    expect([guard.code, guard.hint]).toEqual(['23514', 'DZ23_APPOINTMENT_INVALID_STATUS_TRANSITION']);
    const live = await service.create(ctx(), input({ professionalMemberId: prof, startsAt: '2026-12-14T16:00:00.000Z' }), key('bordas-5'));
    const version = await asApp(scopeA, () => errorOf(app.query("UPDATE public.appointments SET status = 'confirmado' WHERE id = $1::uuid", [live.appointment.id])));
    expect([version.code, version.hint]).toEqual(['23514', 'DZ23_APPOINTMENT_VERSION_REQUIRED']);
    await service.setStatus(ctx(), live.appointment.id, 'confirmado');
    const transition = await asApp(scopeA, () => errorOf(app.query("UPDATE public.appointments SET status = 'agendado', version = version + 1 WHERE id = $1::uuid", [live.appointment.id])));
    expect([transition.code, transition.hint]).toEqual(['23514', 'DZ23_APPOINTMENT_INVALID_STATUS_TRANSITION']);
  });

  it('expediente no fuso do estabelecimento (Manaus) e virada de dia; fora do expediente → 422; timestamptz ↔ ISO exato', async () => {
    const prof = await professional('fuso');
    // Segunda 08:00–10:00 e 22:00–24:00, terça 00:00–02:00 (Manaus, UTC−4).
    await service.setWorkingHours(ctx(), prof, { timeZone: 'America/Manaus', intervals: [
      { weekday: 1, startMinute: 480, endMinute: 600 }, { weekday: 1, startMinute: 1320, endMinute: 1440 }, { weekday: 2, startMinute: 0, endMinute: 120 },
    ] });
    const free = await service.availability(ctx(), { professionalMemberId: prof, date: '2026-12-14', durationMin: 90 });
    expect(free.timeZone).toBe('America/Manaus');
    expect(free.slots.map((slot) => slot.startsAt)).toEqual(['2026-12-14T12:00:00.000Z', '2026-12-15T02:00:00.000Z', '2026-12-15T03:30:00.000Z']);
    const night = await service.create(ctx(), input({ professionalMemberId: prof, startsAt: '2026-12-14T23:00:00-04:00', durationMin: 120 }), key('fuso-noite'));
    expect([night.appointment.startsAt, night.appointment.endsAt, night.appointment.outsideWorkingHours]).toEqual(['2026-12-15T03:00:00.000Z', '2026-12-15T05:00:00.000Z', false]);
    const outside = await errorOf(service.create(ctx(), input({ professionalMemberId: prof, startsAt: '2026-12-14T10:30:00-04:00' }), key('fuso-fora')));
    expect([outside.domain, outside.details]).toEqual(['APPOINTMENT_OUTSIDE_WORKING_HOURS', { reason: 'fora_do_expediente', timeZone: 'America/Manaus' }]);
    const exact = await service.create(ctx(), input({ professionalMemberId: await professional('ms'), startsAt: '2026-12-14T12:00:00.123Z', durationMin: 5 }), key('fuso-ms'));
    expect((await service.get(ctx(), exact.appointment.id)).startsAt).toBe('2026-12-14T12:00:00.123Z');
    // O banco recusa fuso inventado, expediente sobreposto e dois fusos para o mesmo profissional.
    await asApp(scopeA, async () => {
      const insert = (tz: string, weekday: number, start: number, end: number) => app.query(
        'INSERT INTO public.professional_working_hours (tenant_id, company_id, professional_member_id, weekday, start_minute, end_minute, time_zone, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
        [scopeA.tenantId, scopeA.companyId, prof, weekday, start, end, tz, 'teste']);
      for (const [tz, weekday, start, end, expected] of [['BRT', 3, 0, 60, '23514'], ['America/Manaus', 1, 540, 660, '23P01'], ['America/Sao_Paulo', 4, 0, 60, '23P01']] as const) {
        await app.query('SAVEPOINT h');
        expect((await errorOf(insert(tz, weekday, start, end))).code, `${tz} ${weekday}`).toBe(expected);
        await app.query('ROLLBACK TO SAVEPOINT h');
      }
    });
  });

  it('isolamento e "só os seus": a empresa B não lê nem grava agenda da A; técnico só vê a sua; o mesmo 404', async () => {
    const mine = await service.create(ctx(), input({ professionalMemberId: 'tecnico-1', startsAt: '2026-12-20T12:00:00.000Z', customerPartyId: customerA, serviceOrderId: orderA }), key('iso-1'));
    const theirs = await service.create(ctx(), input({ professionalMemberId: 'tecnico-2', startsAt: '2026-12-20T12:00:00.000Z' }), key('iso-2'));
    expect(mine.appointment).toMatchObject({ customerPartyId: customerA, serviceOrderId: orderA });
    const fromB = await asApp(scopeB, async () => ({
      read: (await app.query('SELECT id FROM public.appointments WHERE id = ANY ($1::uuid[])', [[mine.appointment.id, theirs.appointment.id]])).rowCount,
      update: (await app.query("UPDATE public.appointments SET title = 'invasao', version = version + 1 WHERE id = $1::uuid", [mine.appointment.id])).rowCount,
    }));
    expect(fromB).toEqual({ read: 0, update: 0 });
    expect((await errorOf(service.get(ctx('atendente-1', { scope: scopeB }), mine.appointment.id))).domain).toBe('APPOINTMENT_NOT_FOUND');
    const own = ctx('tecnico-1', { ownOnly: true });
    expect((await errorOf(service.get(own, theirs.appointment.id))).domain).toBe('APPOINTMENT_NOT_FOUND');
    expect((await errorOf(service.reschedule(own, theirs.appointment.id, { startsAt: '2026-12-20T15:00:00.000Z', durationMin: 30 }, 99))).domain).toBe('APPOINTMENT_NOT_FOUND');
    const list = await service.list(own, { from: '2026-12-20T00:00:00Z', to: '2026-12-21T00:00:00Z' });
    expect(list.map((item) => item.id)).toEqual([mine.appointment.id]);
    // Profissional sem vínculo ativo nesta empresa (inexistente ou inativo) → 422.
    await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, 'tecnico-inativo', 'operator', 'inactive')",
      [randomUUID(), scopeA.tenantId, scopeA.companyId]);
    for (const outsider of ['tecnico-inativo', 'ninguem-f5e2']) {
      expect((await errorOf(service.create(ctx(), input({ professionalMemberId: outsider, startsAt: '2026-12-20T18:00:00.000Z' }), key(`iso-${outsider}`)))).domain).toBe('APPOINTMENT_PROFESSIONAL_NOT_FOUND');
    }
    // OS e cliente de outra empresa: o mesmo "não encontrado" (FK composta + conferência).
    expect((await errorOf(service.create(ctx('atendente-1', { scope: scopeB }), input({ professionalMemberId: 'tecnico-9', serviceOrderId: orderA }), key('iso-3')))).domain).toBe('APPOINTMENT_SERVICE_ORDER_NOT_FOUND');
    expect((await errorOf(service.create(ctx('atendente-1', { scope: scopeB }), input({ professionalMemberId: 'tecnico-9', customerPartyId: customerA }), key('iso-4')))).domain).toBe('APPOINTMENT_CUSTOMER_NOT_FOUND');
  });

  it('FIX-F5-O2 (item 1): recorte da ROTA (appointmentScopeFor) no banco — membro sem unidade só vê/mexe no agendamento sem unidade; o dono vê tudo', async () => {
    // Inquilino e empresa reais (uuid): a unidade de negócio é da empresa em public.companies (como no M1 da OS).
    const scopeU = { tenantId: randomUUID(), companyId: randomUUID() };
    const unitU = randomUUID();
    await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO FIX-O2', 'active')", [scopeU.tenantId, `tenant-fixo2-${scopeU.tenantId}`]);
    await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO FIX-O2', 'active')",
      [scopeU.companyId, scopeU.tenantId, `empresa-fixo2-${scopeU.companyId}`]);
    await asApp(scopeU, () => app.query(
      "INSERT INTO public.business_units (id, tenant_id, company_id, code, name, status, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, 'Unidade SINTETICO FIX-O2', 'ACTIVE', 'teste:fixo2', now(), now())",
      [unitU, scopeU.tenantId, scopeU.companyId, `UN-${randomUUID().slice(0, 8).toUpperCase()}`]), true);
    for (const id of ['tecnico-1', 'atendente-1']) {
      await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'operator', 'active')",
        [randomUUID(), scopeU.tenantId, scopeU.companyId, id]);
    }
    // O pedido HTTP mínimo que a rota recebe: perfil pronto do A1 e as unidades da sessão (nenhuma).
    const presetAccess = (preset: 'dono' | 'atendente' | 'tecnico'): EffectiveAccess => {
      const profile = PRESET_PROFILES[preset];
      return { profileId: `preset:${preset}`, profileName: profile.name, isOwner: profile.isOwner,
        grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
        scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
    };
    const routeCtx = async (actor: string, preset: 'dono' | 'atendente' | 'tecnico', action: 'view' | 'edit'): Promise<AppointmentContext> => {
      const request = { actor: { id: actor }, authContext: { businessUnitIds: [] }, server: { access: { forRequest: async () => presetAccess(preset) } } } as unknown as FastifyRequest;
      return { ...scopeU, actorId: actor, requestId: 'req-fixo2', ...(await appointmentScopeFor(request, action)), audit: async () => undefined };
    };
    const owner = await routeCtx('dono-1', 'dono', 'edit');
    expect(owner.unitIds).toBeNull();
    const inUnit = await service.create(owner, input({ professionalMemberId: 'tecnico-1', startsAt: '2026-12-22T12:00:00.000Z', businessUnitId: unitU }), key('fixo2-unidade'));
    const noUnit = await service.create(owner, input({ professionalMemberId: 'tecnico-1', startsAt: '2026-12-22T15:00:00.000Z' }), key('fixo2-sem-unidade'));
    const window = { from: '2026-12-22T00:00:00Z', to: '2026-12-23T00:00:00Z' };
    for (const [actor, preset] of [['atendente-1', 'atendente'], ['tecnico-1', 'tecnico']] as const) {
      const view = await routeCtx(actor, preset, 'view');
      const edit = await routeCtx(actor, preset, 'edit');
      expect(view.unitIds, actor).toEqual([]);
      expect((await service.list(view, window)).map((item) => item.id), actor).toEqual([noUnit.appointment.id]);
      for (const attempt of [
        () => service.get(view, inUnit.appointment.id),
        () => service.reschedule(edit, inUnit.appointment.id, { startsAt: '2026-12-22T18:00:00.000Z', durationMin: 60 }, 1),
        () => service.setStatus(edit, inUnit.appointment.id, 'cancelado', { expectedVersion: 1 }),
      ]) {
        expect((await errorOf(attempt())).domain, actor).toBe('APPOINTMENT_NOT_FOUND');
      }
    }
    const attendant = await routeCtx('atendente-1', 'atendente', 'edit');
    expect((await errorOf(service.create(attendant, input({ professionalMemberId: 'tecnico-1', startsAt: '2026-12-23T12:00:00.000Z', businessUnitId: unitU }), key('fixo2-negada')))).domain)
      .toBe('APPOINTMENT_BUSINESS_UNIT_DENIED');
    // Nada mudou no agendamento da unidade; o dono vê os dois.
    expect((await service.get(owner, inUnit.appointment.id))).toMatchObject({ version: 1, status: 'agendado', businessUnitId: unitU });
    expect((await service.list(owner, window)).map((item) => item.id)).toEqual([inUnit.appointment.id, noUnit.appointment.id]);
  });

  it('porta da E3: com a OS travada (T1) na transação, createWithin grava o agendamento nela mesma; conflito desfaz tudo', async () => {
    const prof = await professional('porta-e3');
    const lockOrder = (tx: DatabaseTransaction) =>
      tx.execute(sql`SELECT o.id FROM public.service_orders AS o WHERE o.tenant_id = ${scopeA.tenantId} AND o.company_id = ${scopeA.companyId} AND o.id = ${orderA}::uuid FOR UPDATE`);
    const created = await database.withTenantScope(scopeA, async (tx) => {
      await lockOrder(tx);
      return service.createWithin(tx, ctx(), input({ professionalMemberId: prof, startsAt: '2026-12-22T12:00:00.000Z', serviceOrderId: orderA }), key('porta-e3'));
    });
    expect(created.appointment.serviceOrderId).toBe(orderA);
    const conflict = await errorOf(database.withTenantScope(scopeA, async (tx) => {
      await lockOrder(tx);
      return service.createWithin(tx, ctx(), input({ professionalMemberId: prof, startsAt: '2026-12-22T12:30:00.000Z', serviceOrderId: orderA }), key('porta-e3-conflito'));
    }));
    expect(conflict.domain).toBe('APPOINTMENT_PROFESSIONAL_CONFLICT');
    expect((await service.list(ctx(), { from: '2026-12-22T00:00:00Z', to: '2026-12-23T00:00:00Z', professionalMemberId: prof })).map((item) => item.id)).toEqual([created.appointment.id]);
  });

  it('só-inserção nas chaves de repetição e sem DELETE de agendamento para o dz23_app', async () => {
    const created = await service.create(ctx(), input({ professionalMemberId: await professional('so-insercao') }), key('so-insercao'));
    await asApp(scopeA, async () => {
      for (const statement of [
        "UPDATE public.appointment_requests SET actor_id = 'x' WHERE appointment_id = $1::uuid",
        'DELETE FROM public.appointment_requests WHERE appointment_id = $1::uuid',
        'DELETE FROM public.appointments WHERE id = $1::uuid',
      ]) {
        await app.query('SAVEPOINT p');
        expect((await errorOf(app.query(statement, [created.appointment.id]))).code, statement).toBe('42501');
        await app.query('ROLLBACK TO SAVEPOINT p');
      }
    });
    await admin.query('BEGIN');
    try {
      await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scopeA.tenantId, scopeA.companyId]);
      const blocked = await errorOf(admin.query('DELETE FROM public.appointment_requests WHERE appointment_id = $1::uuid', [created.appointment.id]));
      expect([blocked.code, blocked.hint]).toEqual(['42501', 'DZ23_APPOINTMENT_APPEND_ONLY']);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('leitura em ordem total: duas linhas no mesmo instante voltam sempre na mesma ordem (início, profissional, id)', async () => {
    const start = '2026-12-21T12:00:00.000Z';
    for (const label of ['c', 'a', 'b']) await service.create(ctx(), input({ professionalMemberId: `ordem-${label}`, startsAt: start }), key(`ordem-${label}`));
    const query = { from: '2026-12-21T00:00:00Z', to: '2026-12-22T00:00:00Z' };
    const first = await service.list(ctx(), query);
    expect(first.map((item) => item.professionalMemberId)).toEqual(['ordem-a', 'ordem-b', 'ordem-c']);
    for (let round = 0; round < 3; round += 1) expect((await service.list(ctx(), query)).map((item) => item.id)).toEqual(first.map((item) => item.id));
  });

  it('backfill (função da L1) converte o calendário antigo e lista o que não converteu, sem alterar o JSON; o app não executa', async () => {
    const legacy = (data: Record<string, unknown>, deleted = false) => ({ id: randomUUID(), data, deleted });
    const prof = await professional('legado');
    const rows = {
      ok: legacy({ title: 'Visita SINTETICO', professional: 'Lucas', professionalId: prof, clientId: customerA, startAt: '2026-11-03T12:00:00.000Z', durationMin: 45, status: 'agendado', type: 'visita', startEpochMs: Date.parse('2026-11-03T12:00:00.000Z'), endEpochMs: Date.parse('2026-11-03T12:45:00.000Z') }),
      cancelled: legacy({ title: 'Cancelada SINTETICO', professional: 'Lucas', professionalId: prof, startAt: '2026-11-03T12:15:00.000Z', durationMin: 30, status: 'cancelado', startEpochMs: Date.parse('2026-11-03T12:15:00.000Z'), endEpochMs: Date.parse('2026-11-03T12:45:00.000Z') }),
      noProfessional: legacy({ title: 'Sem profissional SINTETICO', professional: 'Ninguém', startAt: '2026-11-03T15:00:00.000Z', durationMin: 30, status: 'agendado' }),
      badDate: legacy({ title: 'Data ruim SINTETICO', professional: 'Lucas', professionalId: prof, startAt: '03/11/2026 15:00', durationMin: 30, status: 'agendado' }),
      clash: legacy({ title: 'Choque SINTETICO', professional: 'Ana', professionalId: `${prof}-ana`, startAt: '2026-11-04T12:00:00.000Z', durationMin: 60, status: 'confirmado' }),
      // Profissional sem vínculo ativo na empresa (como o 'exemplo-profissional' dos dados de demonstração): a API nova não
      // aceita, então a conversão também não converte.
      noMember: legacy({ title: 'Sem vínculo SINTETICO', professional: 'Profissional Exemplo', professionalId: 'exemplo-profissional', startAt: '2026-11-07T12:00:00.000Z', durationMin: 60, status: 'agendado' }),
      badStatus: legacy({ title: 'Estado ruim SINTETICO', professional: 'Lucas', professionalId: prof, startAt: '2026-11-05T12:00:00.000Z', durationMin: 60, status: 'remarcado' }),
      gone: legacy({ title: 'Apagada SINTETICO', professional: 'Lucas', professionalId: prof, startAt: '2026-11-06T12:00:00.000Z', durationMin: 60, status: 'agendado' }, true),
      // FIX-F5-O2 (item 7): duração menor que o mínimo da API nova (APPOINTMENT_MIN_DURATION_MIN = 5) não converte.
      tooShort: legacy({ title: 'Curta SINTETICO', professional: 'Lucas', professionalId: prof, startAt: '2026-11-08T12:00:00.000Z', durationMin: 4, status: 'agendado' }),
      tooShortEpoch: legacy({ title: 'Curta por instante SINTETICO', professional: 'Lucas', professionalId: prof, startAt: '2026-11-08T13:00:00.000Z', status: 'agendado', startEpochMs: Date.parse('2026-11-08T13:00:00.000Z'), endEpochMs: Date.parse('2026-11-08T13:04:59.000Z') }),
      exactMinimum: legacy({ title: 'Mínima SINTETICO', professional: 'Lucas', professionalId: prof, startAt: '2026-11-08T14:00:00.000Z', durationMin: 5, status: 'agendado' }),
    };
    await admin.query('BEGIN');
    try {
      for (const row of Object.values(rows)) {
        await admin.query(
          "INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by, deleted_at) VALUES ($1, $2, $3, 'calendar', $4::jsonb, 'legado-1', 'legado-1', $5)",
          [row.id, scopeA.tenantId, scopeA.companyId, JSON.stringify(row.data), row.deleted ? '2026-11-30T00:00:00Z' : null],
        );
      }
      await member(`${prof}-ana`);
      // Já existe, pelo caminho novo, um agendamento da Ana no horário do registro "clash".
      await insertRow(admin, scopeA, `${prof}-ana`, '2026-11-04T12:30:00Z', '2026-11-04T13:30:00Z');
      const before = (await admin.query<{ data: string }>("SELECT data::text AS data FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'calendar' ORDER BY id", [tenantId])).rows;
      const report = async () => new Map((await admin.query<{ legacy_record_id: string; outcome: string; reason: string | null; appointment_id: string | null }>(
        'SELECT legacy_record_id::text, outcome, reason, appointment_id::text FROM dz23_private.f5_appointments_backfill_legacy() WHERE legacy_tenant_id = $1', [tenantId],
      )).rows.map((row) => [row.legacy_record_id, row]));
      const first = await report();
      expect(first.size).toBe(10);
      expect([first.get(rows.ok.id)!.outcome, first.get(rows.cancelled.id)!.outcome, first.get(rows.exactMinimum.id)!.outcome]).toEqual(['convertido', 'convertido', 'convertido']);
      expect(Object.fromEntries([...first.values()].filter((row) => row.outcome === 'nao_convertido').map((row) => [row.legacy_record_id, row.reason]))).toEqual({
        [rows.noProfessional.id]: 'sem_profissional', [rows.badDate.id]: 'data_invalida', [rows.clash.id]: 'conflito_de_horario', [rows.badStatus.id]: 'estado_invalido', [rows.noMember.id]: 'profissional_sem_vinculo',
        [rows.tooShort.id]: 'duracao_invalida', [rows.tooShortEpoch.id]: 'duracao_invalida',
      });
      expect(first.has(rows.gone.id)).toBe(false);
      const converted = (await admin.query<{ professional_member_id: string; starts_at: string; ends_at: string; status: string; type: string; customer_party_id: string | null; legacy_record_id: string }>(
        `SELECT professional_member_id, to_char(starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS starts_at, to_char(ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS ends_at,
                status, type, customer_party_id::text, legacy_record_id::text FROM public.appointments WHERE id = $1::uuid`, [first.get(rows.ok.id)!.appointment_id],
      )).rows[0];
      expect(converted).toEqual({ professional_member_id: prof, starts_at: '2026-11-03T12:00:00Z', ends_at: '2026-11-03T12:45:00Z', status: 'agendado', type: 'visita', customer_party_id: customerA, legacy_record_id: rows.ok.id });
      const second = await report();
      expect([second.get(rows.ok.id)!.outcome, second.get(rows.ok.id)!.appointment_id]).toEqual(['ja_convertido', first.get(rows.ok.id)!.appointment_id]);
      const after = (await admin.query<{ data: string }>("SELECT data::text AS data FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'calendar' ORDER BY id", [tenantId])).rows;
      expect(after).toEqual(before);
    } finally {
      await admin.query('ROLLBACK');
    }
    const denied = await errorOf(app.query('SELECT * FROM dz23_private.f5_appointments_backfill_legacy()'));
    expect(denied.code).toBe('42501');
  });

  // Correção O8 (P-E6-b): oportunidade do funil por SQL do dono (migrador): pipeline → etapa → oportunidade, na empresa pedida.
  const opportunity = async (scope: typeof scopeA, title: string) => {
    const pipeline = (await admin.query<{ id: string }>("INSERT INTO public.crm_pipelines (tenant_id, company_id, name) VALUES ($1, $2, $3) RETURNING id::text AS id",
      [scope.tenantId, scope.companyId, `Funil ${title}`])).rows[0]!.id;
    const stage = (await admin.query<{ id: string }>("INSERT INTO public.crm_stages (tenant_id, company_id, pipeline_id, name, kind) VALUES ($1, $2, $3::uuid, 'Contato', 'aberta') RETURNING id::text AS id",
      [scope.tenantId, scope.companyId, pipeline])).rows[0]!.id;
    return (await admin.query<{ id: string }>(`INSERT INTO public.crm_opportunities (tenant_id, company_id, pipeline_id, stage_id, title, owner_id)
      VALUES ($1, $2, $3::uuid, $4::uuid, $5, 'dono-1') RETURNING id::text AS id`, [scope.tenantId, scope.companyId, pipeline, stage, title])).rows[0]!.id;
  };

  it('correção O8 (P-E6-b): vínculo com a oportunidade no banco — FK composta, gravado uma vez, também em estado final; outra empresa → 404', async () => {
    const prof = await professional('oportunidade');
    const oppA = await opportunity(scopeA, 'Oportunidade A SINTETICO');
    const oppA2 = await opportunity(scopeA, 'Oportunidade A2 SINTETICO');
    const oppB = await opportunity(scopeB, 'Oportunidade B SINTETICO');
    const created = (await service.create(ctx(), input({ professionalMemberId: prof, startsAt: '2027-02-01T12:00:00.000Z' }), key('opp'))).appointment;
    expect(created.opportunityId).toBeNull();
    // Oportunidade de outra empresa → o mesmo 404 da inexistente (nada muda).
    expect((await errorOf(service.linkOpportunity(ctx(), created.id, { opportunityId: oppB, expectedVersion: 1, idempotencyKey: key('opp-b') }))).domain).toBe('APPOINTMENT_OPPORTUNITY_NOT_FOUND');
    const linked = await service.linkOpportunity(ctx(), created.id, { opportunityId: oppA, expectedVersion: 1, idempotencyKey: key('opp-a') });
    expect(linked).toMatchObject({ replayed: false, appointment: { opportunityId: oppA, version: 2 } });
    expect((await service.get(ctx(), created.id)).opportunityId).toBe(oppA);
    expect((await service.linkOpportunity(ctx(), created.id, { opportunityId: oppA, expectedVersion: 1, idempotencyKey: key('opp-a-de-novo') })).replayed).toBe(true);
    expect((await errorOf(service.linkOpportunity(ctx(), created.id, { opportunityId: oppA2, expectedVersion: 2, idempotencyKey: key('opp-a2') }))).domain).toBe('APPOINTMENT_OPPORTUNITY_LINKED');
    // O gatilho garante o mesmo no banco (dz23_app): o vínculo não muda nem some; a FK recusa a oportunidade de outra empresa.
    await asApp(scopeA, async () => {
      await app.query('SAVEPOINT s1');
      const change = await errorOf(app.query('UPDATE public.appointments SET crm_opportunity_id = $2::uuid, version = version + 1 WHERE id = $1::uuid', [created.id, oppA2]));
      expect([change.code, change.hint]).toEqual(['23514', 'DZ23_APPOINTMENT_OPPORTUNITY_LINKED']);
      await app.query('ROLLBACK TO SAVEPOINT s1');
      const unlink = await errorOf(app.query('UPDATE public.appointments SET crm_opportunity_id = NULL, version = version + 1 WHERE id = $1::uuid', [created.id]));
      expect(unlink.hint).toBe('DZ23_APPOINTMENT_OPPORTUNITY_LINKED');
      await app.query('ROLLBACK TO SAVEPOINT s1');
      const fresh = (await insertRow(app, scopeA, prof, '2027-02-02T12:00:00Z', '2027-02-02T13:00:00Z')).rows[0]!.id;
      const foreign = await errorOf(app.query('UPDATE public.appointments SET crm_opportunity_id = $2::uuid, version = version + 1 WHERE id = $1::uuid', [fresh, oppB]));
      expect([foreign.code, foreign.constraint]).toEqual(['23503', 'appointments_crm_opportunity_fkey']);
    });
    // Estado final (a visita feita vira oportunidade): só o vínculo passa; vínculo + estado/horário junto não.
    const done = (await service.create(ctx(), input({ professionalMemberId: prof, startsAt: '2027-02-03T12:00:00.000Z' }), key('opp-final'))).appointment;
    const concluded = await service.setStatus(ctx(), done.id, 'concluido');
    expect((await service.linkOpportunity(ctx(), done.id, { opportunityId: oppA2, expectedVersion: concluded.appointment.version, idempotencyKey: key('opp-final-link') })).appointment)
      .toMatchObject({ status: 'concluido', opportunityId: oppA2 });
    const other = (await service.create(ctx(), input({ professionalMemberId: prof, startsAt: '2027-02-04T12:00:00.000Z' }), key('opp-final-2'))).appointment;
    await service.setStatus(ctx(), other.id, 'cancelado');
    await asApp(scopeA, async () => {
      const mixed = await errorOf(app.query("UPDATE public.appointments SET crm_opportunity_id = $2::uuid, status = 'agendado', version = version + 1 WHERE id = $1::uuid", [other.id, oppA]));
      expect([mixed.code, mixed.hint]).toEqual(['23514', 'DZ23_APPOINTMENT_INVALID_STATUS_TRANSITION']);
    });
  });

  it('correção O8 (P-E6-a): equipe da agenda no banco — só ativos da empresa, só id e nome; unidade: dono vê todos, lista vazia = só sem unidade', async () => {
    // Inquilino e empresa reais (uuid): a unidade de negócio é da empresa em public.companies (como no FIX-O2 acima).
    const scopeP = { tenantId: randomUUID(), companyId: randomUUID() };
    await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO O8', 'active')", [scopeP.tenantId, `tenant-o8-${scopeP.tenantId}`]);
    await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO O8', 'active')",
      [scopeP.companyId, scopeP.tenantId, `empresa-o8-${scopeP.companyId}`]);
    const people = { semUnidade: randomUUID(), unidade1: randomUUID(), unidade2: randomUUID(), inativo: randomUUID(), outraEmpresa: randomUUID() };
    const unit1 = randomUUID();
    const unit2 = randomUUID();
    for (const [label, id] of Object.entries(people)) {
      await admin.query("INSERT INTO public.users (id, email, name, status) VALUES ($1, $2, $3, $4)",
        [id, `o8-${label}-${id.slice(0, 8)}@exemplo.test`, `O8 ${label} SINTETICO`, label === 'inativo' ? 'disabled' : 'active']);
    }
    for (const unit of [unit1, unit2]) {
      await asApp(scopeP, () => app.query(
        "INSERT INTO public.business_units (id, tenant_id, company_id, code, name, status, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, 'Unidade SINTETICO O8', 'ACTIVE', 'teste:o8', now(), now())",
        [unit, scopeP.tenantId, scopeP.companyId, `UN-${randomUUID().slice(0, 8).toUpperCase()}`]), true);
    }
    for (const id of [people.semUnidade, people.unidade1, people.unidade2, people.inativo]) {
      await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'operator', 'active')",
        [randomUUID(), scopeP.tenantId, scopeP.companyId, id]);
    }
    await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'operator', 'active')",
      [randomUUID(), scopeB.tenantId, scopeB.companyId, people.outraEmpresa]);
    for (const [unit, user] of [[unit1, people.unidade1], [unit2, people.unidade2]] as const) {
      await asApp(scopeP, () => app.query("INSERT INTO public.business_unit_memberships (id, tenant_id, company_id, business_unit_id, user_id, role, status, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, 'MEMBER', 'ACTIVE', 'teste', now(), now())",
        [randomUUID(), scopeP.tenantId, scopeP.companyId, unit, user]), true);
    }
    const ids = async (unitIds: string[] | null) => (await service.professionals({ ...ctx('atendente-1', { scope: scopeP }), unitIds })).map((item) => item.id);
    const mine = new Set(Object.values(people));
    const filtered = async (unitIds: string[] | null) => (await ids(unitIds)).filter((id) => mine.has(id));
    expect(new Set(await filtered(null))).toEqual(new Set([people.semUnidade, people.unidade1, people.unidade2]));
    expect(await filtered([])).toEqual([people.semUnidade]);
    expect(new Set(await filtered([unit1]))).toEqual(new Set([people.semUnidade, people.unidade1]));
    const all = await service.professionals({ ...ctx('atendente-1', { scope: scopeP }), unitIds: null });
    expect(all.find((item) => item.id === people.unidade1)).toEqual({ id: people.unidade1, name: 'O8 unidade1 SINTETICO' });
    for (const item of all) expect(Object.keys(item).sort()).toEqual(['id', 'name']);
  });
});
