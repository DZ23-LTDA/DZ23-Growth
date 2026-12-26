import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createRecurrencesJob, defaultRecurrencesRuntime } from '../api/src/finance/recurrences/recurrences.job.js';
import {
  RecurrencesService,
  postgresRecurrencesBackend,
  recurrenceDocumentId,
} from '../api/src/finance/recurrences/recurrences.service.js';
import { defaultBankAccountId, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { validEnv } from './helpers/env.js';
import { assinaturaEmDia } from './helpers/generation-gate.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { RecurrenceContext, RecurrenceCreateInput, RecurrenceSystemAudit } from '../api/src/finance/recurrences/recurrences.service.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { FinanceJobContext } from '../api/src/scheduler/finance-worker.runtime.js';

/*
 * F3-B8 no Postgres real (banco descartável dz23_f3_b8, migrações até a 001050), como dz23_app:
 *   - aluguel mensal no dia 31 gera os títulos de 28/02 e 31/03 (origem 'recorrencia', id por HKDF), com a
 *     ocorrência ligada ao título e a trilha de sistema na mesma transação;
 *   - n_vezes: 3 encerra depois da 3ª;
 *   - duas rodadas simultâneas (duas conexões) geram UM título por ocorrência;
 *   - falha ao criar o título (trilha fora do ar) desfaz a linha da ocorrência, o título e os contadores;
 *   - a migração: RLS (B não lê, não altera e não grava na A), ocorrência só inserção (até para o dono), FK
 *     da ocorrência para o título adiada (conferida no COMMIT), modelo com categoria de outra empresa e
 *     recorrência encerrada recusados pelo banco, contadores só sobem.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const APPEND_ONLY = ['fin_recurrence_runs', 'fin_ledger_entries', 'fin_transfers', 'fin_settlements', 'fin_renegotiation_items', 'fin_document_attachments',
  'fin_installments', 'fin_allocations', 'fin_documents', 'fin_renegotiations'] as const;
const OWNER: EffectiveAccess = { profileId: 'dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const auditRequest = { id: 'req-f3-b8', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
const at = (date: string) => new Date(`${date}T15:00:00Z`);

type PgFailure = { code?: string; hint?: string; constraint?: string; cause?: PgFailure };
/** Recusa do banco (o erro do pg pode vir embrulhado pelo drizzle em `cause`): código, dica e restrição. */
async function refusal(promise: Promise<unknown>): Promise<{ code?: string; hint?: string; constraint?: string } | 'ok'> {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    let current = error as PgFailure | undefined;
    for (let depth = 0; current && depth < 5; depth += 1) {
      if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) {
        return { code: current.code, ...(current.hint ? { hint: current.hint } : {}), ...(current.constraint ? { constraint: current.constraint } : {}) };
      }
      current = current.cause;
    }
    throw error;
  }
}

describeWithDatabase('F3-B8: recorrências no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let second: DatabaseService;
  let auditService: AuditTrailService;

  const config = () => ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' }));
  const service = (db: DatabaseService, now: string) => new RecurrencesService({ backend: postgresRecurrencesBackend(db), now: () => at(now) });
  const context = (scope: FinanceScope, actorId = 'dona-b8'): RecurrenceContext => ({
    scope, actorId, access: OWNER,
    audit: async (event, transaction) => auditService.recordInTransaction(auditRequest, { ...(event as AuditEvent), actorId }, transaction!),
  });
  /** Trilha do worker como a do job: empresa da rodada, sistema. */
  const systemAudit = (scope: FinanceScope): RecurrenceSystemAudit => async (event, transaction) =>
    auditService.recordInTransaction(auditRequest, { ...event, scope, actorKind: 'system', actorId: 'sistema:recorrencias' }, transaction!);

  async function addCompany(): Promise<FinanceScope> {
    const scope = { tenantId, companyId: randomUUID() };
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-B8', 'active')",
      [scope.companyId, scope.tenantId, `company-f3b8-${scope.companyId}`]);
    await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    return scope;
  }

  const rent = (scope: FinanceScope, over: Partial<RecurrenceCreateInput> = {}): RecurrenceCreateInput => ({
    idempotencyKey: `aluguel-${randomUUID()}`,
    direction: 'pagar',
    description: 'Aluguel da loja',
    frequency: 'mensal',
    dayOfMonth: 31,
    startDate: '2027-02-01',
    end: { mode: 'sem_fim' },
    template: { allocations: [{ categoryId: defaultCategoryId(scope, 'aluguel'), amountCents: 250_000 }], expectedBankAccountId: defaultBankAccountId(scope) },
    ...over,
  });

  const documentsOf = async (scope: FinanceScope) => (await admin.query(
    `SELECT d.id::text AS id, d.origin, d.competence_date::text AS competence, i.due_date::text AS due, i.amount_cents::int AS amount, d.created_by
       FROM fin_documents d JOIN fin_installments i ON i.document_id = d.id
      WHERE d.tenant_id = $1 AND d.company_id = $2 ORDER BY i.due_date`, [scope.tenantId, scope.companyId])).rows;
  const runsOf = async (recurrenceId: string) => (await admin.query(
    'SELECT occurrence, competence, due_date::text AS due, document_id::text AS document FROM fin_recurrence_runs WHERE recurrence_id = $1 ORDER BY occurrence',
    [recurrenceId])).rows;
  const ruleOf = async (recurrenceId: string) => (await admin.query(
    'SELECT status, generated_count, skipped_count, next_date::text AS next FROM fin_recurrences WHERE id = $1', [recurrenceId])).rows[0];

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(config());
    second = new DatabaseService(config());
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-B8', 'active')", [tenantId, `tenant-f3b8-${tenantId}`]);
  }, 60_000);

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await second?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  /** Limpa como dono (as só-inserção recusam DELETE até do dono, então o gatilho sai só nesta transação). */
  async function cleanup(): Promise<void> {
    await admin.query('BEGIN');
    try {
      for (const table of APPEND_ONLY) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      for (const table of APPEND_ONLY) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of APPEND_ONLY) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      await admin.query('ALTER TABLE fin_recurrences DISABLE TRIGGER USER');
      await admin.query('DELETE FROM fin_recurrences WHERE tenant_id = $1', [tenantId]);
      await admin.query('ALTER TABLE fin_recurrences ENABLE TRIGGER USER');
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    await admin.query('DELETE FROM fin_dre_layouts WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    for (const table of ['fin_settings', 'fin_bank_accounts', 'fin_cost_centers']) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
    for (let round = 0; round < 4; round += 1) {
      await admin.query('DELETE FROM fin_categories AS c WHERE c.tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM fin_categories AS child WHERE child.parent_id = c.id)', [tenantId]);
    }
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
  }

  it('aluguel mensal no dia 31 gera 28/02 e 31/03 (origem recorrência, ocorrência ligada ao título, trilha de sistema)', async () => {
    const scope = await addCompany();
    const { recurrence } = await service(database, '2027-01-20').create(context(scope), rent(scope));
    expect(recurrence).toMatchObject({ nextDate: '2027-02-28', status: 'ativa', ownerId: 'dona-b8' });
    const report = await service(database, '2027-03-31').generateDue(scope, { now: at('2027-03-31'), audit: systemAudit(scope) });
    expect(report).toEqual({ processed: 2, failed: 0, errors: [] });
    const docs = await documentsOf(scope);
    expect(docs.map((row) => [row.due, row.competence, row.amount, row.origin, row.created_by])).toEqual([
      ['2027-02-28', '2027-02-28', 250_000, 'recorrencia', 'sistema:recorrencias'],
      ['2027-03-31', '2027-03-31', 250_000, 'recorrencia', 'sistema:recorrencias'],
    ]);
    expect(docs.map((row) => row.id)).toEqual([recurrenceDocumentId(scope, recurrence.id, 1), recurrenceDocumentId(scope, recurrence.id, 2)]);
    expect(await runsOf(recurrence.id)).toEqual([
      { occurrence: 1, competence: '2027-02', due: '2027-02-28', document: docs[0]!.id },
      { occurrence: 2, competence: '2027-03', due: '2027-03-31', document: docs[1]!.id },
    ]);
    expect(await ruleOf(recurrence.id)).toEqual({ status: 'ativa', generated_count: 2, skipped_count: 0, next: '2027-04-30' });
    const trail = (await admin.query(`SELECT action, actor_kind, actor_id FROM audit_trail WHERE tenant_id = $1 AND company_id = $2 ORDER BY occurred_at, id`,
      [scope.tenantId, scope.companyId])).rows;
    // Na mesma transação o horário é o mesmo: compara o conjunto.
    expect(trail.map((row) => row.action).sort()).toEqual(['finance.document.create', 'finance.document.create', 'finance.recurrence.create',
      'finance.recurrence.generate', 'finance.recurrence.generate']);
    expect(trail.filter((row) => row.action === 'finance.recurrence.generate').every((row) => row.actor_kind === 'system' && row.actor_id === 'sistema:recorrencias')).toBe(true);

    // Rodar de novo não duplica.
    expect(await service(database, '2027-03-31').generateDue(scope, { now: at('2027-03-31'), audit: systemAudit(scope) })).toMatchObject({ processed: 0 });
    expect(await documentsOf(scope)).toHaveLength(2);
  });

  it('a rotina do worker (runtime padrão: conexão do app, trilha de sistema) gera e n_vezes: 3 encerra depois da 3ª', async () => {
    const scope = await addCompany();
    const { recurrence } = await service(database, '2027-01-01').create(context(scope), rent(scope, { dayOfMonth: 10, startDate: '2027-01-01', end: { mode: 'n_vezes', count: 3 } }));
    const job = createRecurrencesJob((ctx) => defaultRecurrencesRuntime(ctx, config(), assinaturaEmDia));
    const ctx: FinanceJobContext = { now: at('2027-12-31'), scope, database, checkpoint: async () => undefined,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined } };
    expect(await job.run(ctx)).toEqual({ processed: 3, failed: 0 });
    expect(await ruleOf(recurrence.id)).toEqual({ status: 'encerrada', generated_count: 3, skipped_count: 0, next: null });
    expect((await documentsOf(scope)).map((row) => row.due)).toEqual(['2027-01-10', '2027-02-10', '2027-03-10']);
    expect(await job.run(ctx)).toEqual({ processed: 0, failed: 0 });
    const generated = (await admin.query(`SELECT count(*)::int AS total FROM audit_trail WHERE tenant_id = $1 AND company_id = $2 AND action = 'finance.recurrence.generate'
      AND actor_kind = 'system'`, [scope.tenantId, scope.companyId])).rows[0];
    expect(generated.total).toBe(3);
  });

  it('duas rodadas simultâneas (duas conexões) geram um título por ocorrência', async () => {
    const scope = await addCompany();
    const { recurrence } = await service(database, '2027-01-01').create(context(scope), rent(scope, { dayOfMonth: 5, startDate: '2027-01-01' }));
    const run = (db: DatabaseService) => service(db, '2027-06-02').generateDue(scope, { now: at('2027-06-02'), audit: systemAudit(scope) });
    const [left, right] = await Promise.all([run(database), run(second)]);
    expect(left.processed + right.processed).toBe(6);
    expect(left.failed + right.failed).toBe(0);
    expect((await documentsOf(scope)).map((row) => row.due)).toEqual(['2027-01-05', '2027-02-05', '2027-03-05', '2027-04-05', '2027-05-05', '2027-06-05']);
    expect((await runsOf(recurrence.id)).map((row) => row.occurrence)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('falha ao criar o título desfaz a ocorrência, o título e os contadores; a próxima rodada gera o mesmo título', async () => {
    const scope = await addCompany();
    const { recurrence } = await service(database, '2027-01-01').create(context(scope), rent(scope, { dayOfMonth: 5, startDate: '2027-01-01' }));
    // A trilha cai DEPOIS de o título ser gravado (no evento da recorrência): tudo volta.
    const failing: RecurrenceSystemAudit = async (event, transaction) => {
      if (event.action === 'finance.recurrence.generate') throw Object.assign(new Error('trilha fora do ar'), { code: 'AUDIT_WRITE_FAILED' });
      await systemAudit(scope)(event, transaction);
    };
    expect(await service(database, '2027-01-03').generateDue(scope, { now: at('2027-01-03'), audit: failing })).toEqual({ processed: 0, failed: 1, errors: ['AUDIT_WRITE_FAILED'] });
    expect(await runsOf(recurrence.id)).toEqual([]);
    expect(await documentsOf(scope)).toEqual([]);
    expect(await ruleOf(recurrence.id)).toEqual({ status: 'ativa', generated_count: 0, skipped_count: 0, next: '2027-01-05' });
    expect(await service(database, '2027-01-03').generateDue(scope, { now: at('2027-01-03'), audit: systemAudit(scope) })).toMatchObject({ processed: 1, failed: 0 });
    expect((await documentsOf(scope)).map((row) => row.id)).toEqual([recurrenceDocumentId(scope, recurrence.id, 1)]);
  });

  it('RLS: a empresa B não lê, não altera e não grava ocorrência na recorrência da A', async () => {
    const a = await addCompany();
    const b = await addCompany();
    const { recurrence } = await service(database, '2027-01-20').create(context(a), rent(a));
    const seen = await database.withTenantScope(b, (tx) => tx.execute(sql`SELECT count(*)::int AS total FROM public.fin_recurrences WHERE id = ${recurrence.id}::uuid`));
    expect((seen.rows[0] as { total: number }).total).toBe(0);
    const updated = await database.withTenantScope(b, (tx) => tx.execute(sql`UPDATE public.fin_recurrences SET description = 'invadido' WHERE id = ${recurrence.id}::uuid RETURNING id`));
    expect(updated.rows).toHaveLength(0);
    // O serviço da B não acha (404).
    await expect(service(database, '2027-01-20').get(context(b), recurrence.id)).rejects.toMatchObject({ code: 'RECURRENCE_NOT_FOUND' });
    // Ocorrência com o escopo da B apontando a recorrência da A: FK composta.
    expect(await refusal(database.withTenantScope(b, (tx) => tx.execute(sql`INSERT INTO public.fin_recurrence_runs (tenant_id, company_id, recurrence_id, occurrence, competence, due_date, document_id, created_by)
      VALUES (${b.tenantId}, ${b.companyId}, ${recurrence.id}::uuid, 1, '2027-02', '2027-02-28', ${randomUUID()}::uuid, 'teste')`)))).toMatchObject({ code: '23503' });
    // Com o escopo da A pela sessão da B: a política recusa.
    expect(await refusal(database.withTenantScope(b, (tx) => tx.execute(sql`INSERT INTO public.fin_recurrence_runs (tenant_id, company_id, recurrence_id, occurrence, competence, due_date, document_id, created_by)
      VALUES (${a.tenantId}, ${a.companyId}, ${recurrence.id}::uuid, 1, '2027-02', '2027-02-28', ${randomUUID()}::uuid, 'teste')`)))).toMatchObject({ code: '42501' });
    expect((await admin.query('SELECT description FROM fin_recurrences WHERE id = $1', [recurrence.id])).rows[0].description).toBe('Aluguel da loja');
  });

  it('ocorrência só inserção (app sem privilégio; dono barrado pelo gatilho) e FK do título conferida no COMMIT', async () => {
    const scope = await addCompany();
    const { recurrence } = await service(database, '2027-01-01').create(context(scope), rent(scope, { dayOfMonth: 5, startDate: '2027-01-01' }));
    await service(database, '2027-01-03').generateDue(scope, { now: at('2027-01-03'), audit: systemAudit(scope) });
    expect(await refusal(database.withTenantScope(scope, (tx) => tx.execute(sql`UPDATE public.fin_recurrence_runs SET competence = '2027-03' WHERE recurrence_id = ${recurrence.id}::uuid`))))
      .toMatchObject({ code: '42501' });
    expect(await refusal(database.withTenantScope(scope, (tx) => tx.execute(sql`DELETE FROM public.fin_recurrence_runs WHERE recurrence_id = ${recurrence.id}::uuid`))))
      .toMatchObject({ code: '42501' });
    expect(await refusal(admin.query('DELETE FROM fin_recurrence_runs WHERE recurrence_id = $1', [recurrence.id]))).toMatchObject({ code: '42501', hint: 'DZ23_FINANCE_APPEND_ONLY' });
    expect(await refusal(admin.query('DELETE FROM fin_recurrences WHERE id = $1', [recurrence.id]))).not.toBe('ok');
    // Título que não existe: a FK adiada só recusa no COMMIT (a ocorrência sozinha nunca fica).
    expect(await refusal(database.withTenantScope(scope, (tx) => tx.execute(sql`INSERT INTO public.fin_recurrence_runs (tenant_id, company_id, recurrence_id, occurrence, competence, due_date, document_id, created_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${recurrence.id}::uuid, 9, '2027-09', '2027-09-05', ${randomUUID()}::uuid, 'teste')`))))
      .toMatchObject({ code: '23503', constraint: 'fin_recurrence_runs_document_fkey' });
    // Competência diferente do mês do vencimento: CHECK.
    expect(await refusal(admin.query(`INSERT INTO fin_recurrence_runs (tenant_id, company_id, recurrence_id, occurrence, competence, due_date, document_id, created_by)
      VALUES ($1, $2, $3, 10, '2027-01', '2027-10-05', $4, 'teste')`, [scope.tenantId, scope.companyId, recurrence.id, randomUUID()])))
      .toMatchObject({ code: '23514', constraint: 'fin_recurrence_runs_competence_check' });
  });

  it('o banco recusa: categoria de outra empresa ou do tipo errado, contador voltando, encerrada mudando e chave mudando', async () => {
    const a = await addCompany();
    const b = await addCompany();
    const insert = (scope: FinanceScope, categoryId: string) => database.withTenantScope(scope, (tx: DatabaseTransaction) => tx.execute(sql`
      INSERT INTO public.fin_recurrences (tenant_id, company_id, direction, description, template, frequency, day_of_month, start_date, end_mode, next_date, owner_id, idempotency_key, created_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, 'pagar', 'Direto no banco', ${JSON.stringify({ allocations: [{ categoryId, costCenterId: null, amountCents: 100 }] })}::jsonb,
        'mensal', 5, '2027-01-01', 'sem_fim', '2027-01-05', 'x', ${`direto-${randomUUID()}`}, 'teste')`));
    expect(await refusal(insert(a, defaultCategoryId(b, 'aluguel')))).toMatchObject({ code: '23503', hint: 'DZ23_FINANCE_RECURRENCE_REF_UNKNOWN' });
    expect(await refusal(insert(a, defaultCategoryId(a, 'servicos')))).toMatchObject({ code: '23503', hint: 'DZ23_FINANCE_RECURRENCE_REF_UNKNOWN' });
    expect(await refusal(insert(a, defaultCategoryId(a, 'aluguel')))).toBe('ok');

    const { recurrence } = await service(database, '2027-01-01').create(context(a), rent(a, { dayOfMonth: 5, startDate: '2027-01-01' }));
    await service(database, '2027-01-03').generateDue(a, { now: at('2027-01-03'), audit: systemAudit(a) });
    const app = (statement: ReturnType<typeof sql>) => refusal(database.withTenantScope(a, (tx) => tx.execute(statement)));
    expect(await app(sql`UPDATE public.fin_recurrences SET generated_count = 0 WHERE id = ${recurrence.id}::uuid`)).toMatchObject({ code: '23514', hint: 'DZ23_FINANCE_RECURRENCE_COUNT_INVALID' });
    expect(await app(sql`UPDATE public.fin_recurrences SET direction = 'receber' WHERE id = ${recurrence.id}::uuid`)).toMatchObject({ code: '42501' });
    expect(await app(sql`UPDATE public.fin_recurrences SET status = 'pausada', next_date = NULL WHERE id = ${recurrence.id}::uuid`))
      .toMatchObject({ code: '23514', constraint: 'fin_recurrences_next_check' });
    await service(database, '2027-01-03').end(context(a), recurrence.id, { reason: 'fim' });
    expect(await app(sql`UPDATE public.fin_recurrences SET status = 'ativa', next_date = '2027-03-05' WHERE id = ${recurrence.id}::uuid`))
      .toMatchObject({ code: '23514', hint: 'DZ23_FINANCE_RECURRENCE_ENDED' });
    await expect(service(database, '2027-01-03').resume(context(a), recurrence.id, {})).rejects.toMatchObject({ code: 'RECURRENCE_ENDED' });
  });

  it('a lista de empresas do worker (000500) continua só para dz23_scheduler', async () => {
    const rows = (await admin.query(`SELECT has_function_privilege('dz23_scheduler', 'dz23_private.finance_worker_companies()', 'EXECUTE') AS scheduler,
      has_function_privilege('dz23_app', 'dz23_private.finance_worker_companies()', 'EXECUTE') AS app,
      (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'dz23_private' AND p.proname = 'finance_worker_companies') AS total`)).rows[0];
    expect(rows).toEqual({ scheduler: true, app: false, total: 1 });
  });
});
