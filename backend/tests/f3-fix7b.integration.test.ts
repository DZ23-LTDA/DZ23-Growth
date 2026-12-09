import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { PostgresAccountingEventRepository } from '../api/src/accounting-events/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleFinanceLedgerRepository, FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/index.js';
import { FinanceTitlesService, InMemoryFinanceAttachmentStore, postgresFinanceTitlesBackend } from '../api/src/finance/ledger/titles.service.js';
import { PostgresPosFinanceStore } from '../api/src/finance/pos-finance-ledger.service.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { FinanceSetupService, postgresFinanceSetupBackend } from '../api/src/finance/setup/setup.service.js';
import { DrizzleChargesRepository } from '../api/src/payments/charges/index.js';
import { validEnv } from './helpers/env.js';
import { ledgerFixture } from './helpers/finance-ledger-contract.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AccountingEventPayload } from '../api/src/accounting-events/index.js';
import type { AccountingEventSink } from '../api/src/accounting-events/accounting-event.repository.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { CreateDocumentInput, FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { LedgerFixture } from './helpers/finance-ledger-contract.js';

/*
 * F3-FIX7b no Postgres real (banco descartável dz23_f3_fix7b, como dz23_app; nenhuma migração nova):
 *   3. a baixa trava a conta (FOR SHARE): com a linha da conta sendo alterada por outra transação (desativar,
 *      mudar a abertura — trava FOR NO KEY UPDATE), a baixa ESPERA (aqui: lock_timeout) em vez de lançar no caixa
 *      de uma conta que pode estar sendo desativada ou ter a abertura movida;
 *   7. pessoa anonimizada (LGPD) não casa nos "finds" do financeiro: o cliente do PDV vira "Cliente não
 *      localizado" (sem vínculo) e a cobrança nova não leva o pagador anonimizado;
 *  11. a reprogramação da parcela e o evento contábil vão juntos: se o evento falha, a parcela fica como estava;
 *  B/AE (lote 7). o evento do saldo inicial e o da reprogramação têm id ESTÁVEL: a transação que falhou e é
 *      repetida (retry) grava o MESMO fato — antes a semente levava o relógio de parede e cada tentativa era outro fato;
 *  13. o título novo trava a pessoa (FOR SHARE) antes de conferir que ela não está excluída/anonimizada: com a
 *      pessoa sendo alterada (exclusão, anonimização) por outra transação, o título ESPERA.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const scope: FinanceScope = { tenantId, companyId: randomUUID() };
const NOW = new Date('2026-12-08T15:00:00.000Z');
const owner = { isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } } as unknown as EffectiveAccess;
const actor: FinanceActor = { actorId: 'usuario-fix7b', access: owner, via: 'api' };

function codeOf(error: unknown): string | undefined {
  let current = error as { code?: unknown; cause?: unknown } | undefined;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) return current.code;
    current = current.cause as typeof current;
  }
  return (error as { code?: string } | undefined)?.code;
}

describeWithDatabase('F3-FIX7b: travas, anonimizados e atomicidade (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const holder = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let fx: LedgerFixture;
  const ledger = () => new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined, now: () => NOW }));

  const party = async (name: string) => {
    const id = randomUUID();
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['customer'], $4, 'usuario-fix7b', 'usuario-fix7b', 'usuario-fix7b')`, [id, tenantId, scope.companyId, name]);
    return id;
  };
  const anonymize = (id: string) => admin.query(`UPDATE public.parties SET anonymized_at = now(), name = 'Titular anonimizado', email = NULL, phone = NULL, mobile = NULL
    WHERE tenant_id = $1 AND company_id = $2 AND id = $3`, [tenantId, scope.companyId, id]);

  const receivable = (over: Partial<CreateDocumentInput> = {}): CreateDocumentInput => ({
    direction: 'receber', description: 'Serviço FIX7b', competenceDate: '2026-12-01', origin: 'manual', ownerId: actor.actorId,
    allocations: [{ categoryId: fx.income, costCenterId: fx.centerA, amountCents: 30_000 }], installments: [{ dueDate: '2026-12-20', amountCents: 30_000 }],
    idempotencyKey: `fix7b-${randomUUID()}`, ...over,
  });

  /** Roda o trabalho com lock_timeout curto: quem precisa da trava ocupada sai com 55P03 em vez de esperar. */
  const withShortLock = <T>(work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, async (tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout = '1500ms'`);
    return work(tx);
  });

  /** Outra transação segura a linha como um UPDATE comum (FOR NO KEY UPDATE) enquanto `work` roda. */
  async function whileRowUpdating<T>(table: 'fin_bank_accounts' | 'parties', id: string, work: () => Promise<T>): Promise<T> {
    await holder.query('BEGIN');
    try {
      await holder.query(`UPDATE public.${table} SET updated_by = updated_by WHERE tenant_id = $1 AND company_id = $2 AND id = $3`, [tenantId, scope.companyId, id]);
      return await work();
    } finally {
      await holder.query('ROLLBACK');
    }
  }

  beforeAll(async () => {
    await admin.connect();
    await holder.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '8000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-FIX7b', 'active')", [tenantId, `tenant-f3fix7b-${tenantId}`]);
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa FIX7b', 'active')", [scope.companyId, tenantId, `company-f3fix7b-${scope.companyId}`]);
    fx = await ledgerFixture({
      repository: new DrizzleFinanceLedgerRepository(),
      setup: new DrizzleFinanceSetupRepository(),
      run: (s, work) => database.withTenantScope(s, work),
      provision: (s) => database.withTenantScope(s, (tx) => provisionFinanceDefaults(tx, s)),
      freshScope: async () => scope,
    }, scope);
  }, 60_000);

  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await holder.end().catch(() => undefined);
    await admin.end();
  });

  it('item 3: com a conta sendo alterada por outra transação, a baixa espera a trava da conta (não lança por baixo)', async () => {
    const view = await database.withTenantScope(scope, (tx) => ledger().createDocument(tx, actor, scope, receivable()));
    const installmentId = view.installments[0]!.id;
    let failure: unknown = null;
    await whileRowUpdating('fin_bank_accounts', fx.accountId, async () => {
      failure = await withShortLock((tx) => ledger().settle(tx, actor, scope, { installmentId, paidOn: '2026-12-08', bankAccountId: fx.accountId, method: 'pix',
        source: 'manual', idempotencyKey: `fix7b-baixa-${randomUUID()}` })).then(() => null, (error: unknown) => error);
    });
    expect(codeOf(failure)).toBe('55P03');
    // Sem a outra transação, a mesma baixa passa (a trava compartilhada não bloqueia outras baixas).
    const settled = await database.withTenantScope(scope, (tx) => ledger().settle(tx, actor, scope, { installmentId, paidOn: '2026-12-08', bankAccountId: fx.accountId,
      method: 'pix', source: 'manual', idempotencyKey: `fix7b-baixa-${randomUUID()}` }));
    expect(settled.installment.status).toBe('paga');
  });

  it('item 13: com a pessoa sendo alterada (exclusão/anonimização) por outra transação, o título novo espera a trava da pessoa', async () => {
    const partyId = await party('Cliente FIX7b trava');
    let failure: unknown = null;
    await whileRowUpdating('parties', partyId, async () => {
      failure = await withShortLock((tx) => ledger().createDocument(tx, actor, scope, receivable({ partyId }))).then(() => null, (error: unknown) => error);
    });
    expect(codeOf(failure)).toBe('55P03');
    // Depois da anonimização, a pessoa não serve mais para título novo.
    await anonymize(partyId);
    await expect(database.withTenantScope(scope, (tx) => ledger().createDocument(tx, actor, scope, receivable({ partyId })))).rejects.toMatchObject({ code: 'FINANCE_REF_NOT_FOUND' });
  });

  it('item 7: o cliente anonimizado do PDV vira "Cliente não localizado" (sem vínculo); o vivo continua ligado', async () => {
    const alive = await party('Cliente Vivo FIX7b');
    const gone = await party('Cliente Que Pediu Exclusão');
    await anonymize(gone);
    const store = new PostgresPosFinanceStore();
    const [aliveCustomer, goneCustomer] = await database.withTenantScope(scope, async (tx) => [
      await store.resolveCustomer(tx as never, scope, alive),
      await store.resolveCustomer(tx as never, scope, gone),
    ]);
    expect(aliveCustomer).toEqual({ name: 'Cliente Vivo FIX7b', partyId: alive });
    expect(goneCustomer).toEqual({ name: 'Cliente não localizado' });
  });

  it('item 7: a cobrança nova de título de pessoa anonimizada depois do lançamento não leva o pagador anonimizado', async () => {
    const partyId = await party('Cliente Cobrança FIX7b');
    const view = await database.withTenantScope(scope, (tx) => ledger().createDocument(tx, actor, scope, receivable({ partyId })));
    const installmentId = view.installments[0]!.id;
    const charges = new DrizzleChargesRepository(database);
    const before = await database.withTenantScope(scope, (tx) => charges.installmentContext(tx, scope, installmentId));
    expect(before?.payer?.name).toBe('Cliente Cobrança FIX7b');
    await anonymize(partyId);
    const after = await database.withTenantScope(scope, (tx) => charges.installmentContext(tx, scope, installmentId));
    expect(after).not.toBeNull();
    expect(after!.payer).toBeNull();
  });

  it('item 11: reprogramar e o evento contábil são atômicos — evento falhou, a parcela fica como estava', async () => {
    const view = await database.withTenantScope(scope, (tx) => ledger().createDocument(tx, actor, scope, receivable()));
    const installmentId = view.installments[0]!.id;
    const failing: AccountingEventSink<DatabaseTransaction> = {
      record: async () => { throw Object.assign(new Error('ACCOUNTING_EVENT_WRITE_FAILED'), { code: 'ACCOUNTING_EVENT_WRITE_FAILED' }); },
      findBySource: async () => null,
    };
    const titles = new FinanceTitlesService<DatabaseTransaction>({ backend: { ...postgresFinanceTitlesBackend(database), events: failing },
      attachments: new InMemoryFinanceAttachmentStore(), charges: null, now: () => NOW });
    const context = { scope, actorId: actor.actorId, access: owner, audit: async () => undefined };
    await expect(titles.reschedule(context, installmentId, { dueDate: '2026-12-30', reason: 'teste de atomicidade' })).rejects.toMatchObject({ code: 'ACCOUNTING_EVENT_WRITE_FAILED' });
    const row = (await admin.query('SELECT due_date::text AS due_date FROM public.fin_installments WHERE tenant_id = $1 AND id = $2', [tenantId, installmentId])).rows[0];
    expect(row).toEqual({ due_date: '2026-12-20' });
    const events = (await admin.query("SELECT count(*)::int AS n FROM public.accounting_events WHERE tenant_id = $1 AND event_type = 'finance.installment.rescheduled' AND source_entity_id = $2",
      [tenantId, installmentId])).rows[0];
    expect(events).toEqual({ n: 0 });
  });

  /** Sink que guarda o id de cada fato pedido e falha na 1ª vez (a transação desfaz tudo; o app repete). */
  function failingOnce(): { sink: AccountingEventSink<DatabaseTransaction>; seen: AccountingEventPayload[] } {
    const real = new PostgresAccountingEventRepository();
    const seen: AccountingEventPayload[] = [];
    return {
      seen,
      sink: {
        record: async (tx, event) => {
          seen.push(event);
          if (seen.length === 1) throw Object.assign(new Error('ACCOUNTING_EVENT_WRITE_FAILED'), { code: 'ACCOUNTING_EVENT_WRITE_FAILED' });
          return real.record(tx, event);
        },
        findBySource: (tx, s, domain, id) => real.findBySource(tx, s, domain, id),
      },
    };
  }

  it('achado B: saldo inicial alterado — a repetição depois da falha grava o MESMO evento (id estável, sem relógio de parede)', async () => {
    const { sink, seen } = failingOnce();
    const service = new FinanceSetupService<DatabaseTransaction>({ ...postgresFinanceSetupBackend(database), events: sink });
    const context = { scope, actorId: actor.actorId, audit: async () => undefined };
    const patch = { openingBalanceCents: 123_456 };
    await expect(service.updateBankAccount(context, 'all', fx.otherAccountId, patch)).rejects.toMatchObject({ code: 'ACCOUNTING_EVENT_WRITE_FAILED' });
    await new Promise((resolve) => setTimeout(resolve, 15));
    await service.updateBankAccount(context, 'all', fx.otherAccountId, patch);
    expect(seen).toHaveLength(2);
    expect(seen[1]!.source.eventId).toBe(seen[0]!.source.eventId);
    expect(seen[1]!.id).toBe(seen[0]!.id);
    const rows = (await admin.query("SELECT count(*)::int AS n FROM public.accounting_events WHERE tenant_id = $1 AND event_type = 'finance.bank_account.opening_balance_set' AND source_entity_id = $2",
      [tenantId, fx.otherAccountId])).rows[0];
    expect(rows).toEqual({ n: 1 });
  });

  it('achado AE (MÉDIO): reprogramação repetida depois da falha grava o MESMO evento (sem o instante na semente)', async () => {
    const view = await database.withTenantScope(scope, (tx) => ledger().createDocument(tx, actor, scope, receivable()));
    const installmentId = view.installments[0]!.id;
    const { sink, seen } = failingOnce();
    // Relógio de verdade (sem `now` injetado): antes, o instante entrava na semente e cada tentativa era outro fato.
    const titles = new FinanceTitlesService<DatabaseTransaction>({ backend: { ...postgresFinanceTitlesBackend(database), events: sink },
      attachments: new InMemoryFinanceAttachmentStore(), charges: null });
    const context = { scope, actorId: actor.actorId, access: owner, audit: async () => undefined };
    const input = { dueDate: '2026-12-29', reason: 'repetição depois da falha' };
    await expect(titles.reschedule(context, installmentId, input)).rejects.toMatchObject({ code: 'ACCOUNTING_EVENT_WRITE_FAILED' });
    await new Promise((resolve) => setTimeout(resolve, 15));
    await titles.reschedule(context, installmentId, input);
    expect(seen).toHaveLength(2);
    expect(seen[1]!.source.eventId).toBe(seen[0]!.source.eventId);
  });
});
