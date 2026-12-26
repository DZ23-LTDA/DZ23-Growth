import { randomInt, randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { buildAccountingEvent } from '../api/src/accounting-events/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { PostgresDashboardSettled } from '../api/src/dashboard/dashboard-finance.source.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleFinanceLedgerRepository, FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/index.js';
import { DrizzleFinanceSetupRepository, FINANCE_SYSTEM_CATEGORIES, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { postgresReportReadExecutor } from '../api/src/reports/engine/index.js';
import { postgresOperationalSummaryReader } from '../api/src/reports/indicators/operational-summary.reader.js';
import { periodTitlesCountFromWhere, periodTitlesFromWhere } from '../api/src/reports/indicators/period-titles.sql.js';
import { postgresKpisReader } from '../api/src/reports/library/kpis.reader.js';
import { postgresOperationalRawReader } from '../api/src/reports/reconciliation/operational-raw.reader.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { referenceKpiSettlements } from './helpers/f6-fix-perf-2-legado.js';
import { legacyCashByDay, legacyPeriodTitlesFromWhere, legacyRawFinance } from './helpers/f6-fix-perf-legado.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { TitleVisibility } from '../api/src/finance/ledger/ledger.types.js';
import type { TitleViews } from '../api/src/reports/indicators/period-titles.sql.js';

/*
 * F6-FIX-PERF: as consultas do financeiro do resumo foram reescritas só para ficarem rápidas. Aqui a consulta antiga
 * (`helpers/f6-fix-perf-legado.ts`) e a nova leem o MESMO retrato e têm de dar os mesmos números, em títulos de todo jeito: abertos,
 * pagos em parte, pagos, pagos em duas vezes (uma dentro e outra fora do período), estornados, estornados e pagos de novo,
 * cancelados e baixados sem dinheiro; de duas pessoas, em dois centros e duas contas, criados perto da virada do dia; em períodos
 * cheios, de um dia e vazios; para o dono, para "só os seus" e para centro e conta restritos. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

type Scope = { tenantId: string; companyId: string };
const ZONE = 'America/Sao_Paulo';
const TODAY = '2026-12-21';
const NOW = '2026-12-21T15:00:00.000Z';
const OWNERS = ['u-ana', 'u-bia'] as const;
const actor: FinanceActor = { actorId: OWNERS[0], access: 'system', via: 'api' };
const ALL: TitleVisibility = { costCenterIds: 'all', bankAccountIds: 'all' };

const PERIODS = [
  { from: '2026-12-01', to: '2026-12-21' }, { from: '2026-11-01', to: '2026-11-30' }, { from: '2026-12-10', to: '2026-12-10' },
  { from: '2026-01-01', to: '2026-12-31' }, { from: '2020-01-01', to: '2020-12-31' }, { from: '2027-01-01', to: '2027-01-31' },
];

/** Como cada parcela termina: as baixas (parte do valor e dia) e o que se faz depois. O estorno entra no dia `undoOn` (R-DIN-04). */
const ENDINGS: ReadonlyArray<{ pays: ReadonlyArray<readonly [share: number, day: string]>; undo?: 'ultima' | 'todas'; undoOn?: string; again?: string; cancel?: true; noCash?: string }> = [
  { pays: [] }, { pays: [[0.4, '2026-12-05']] }, { pays: [[1, '2026-12-10']] }, { pays: [[1, '2026-11-15']] },
  { pays: [[0.5, '2026-11-20'], [0.5, '2026-12-12']] }, { pays: [[0.5, '2026-12-12'], [0.5, '2026-11-20']] },
  { pays: [[1, '2026-12-08']], undo: 'ultima', undoOn: '2026-12-20' }, { pays: [[1, '2026-11-08']], undo: 'todas', undoOn: '2026-12-17', again: '2026-12-18' },
  { pays: [[0.3, '2026-11-25'], [0.7, '2026-12-15']], undo: 'ultima', undoOn: '2026-12-23' }, { pays: [[0.3, '2026-12-01'], [0.7, '2026-12-21']] },
  { pays: [], cancel: true }, { pays: [], noCash: '2026-12-09' },
  // Adiantamento: pago antes da emissão do título (competência 01/11).
  { pays: [[0.6, '2026-10-20'], [0.4, '2026-12-12']] },
];
/** Instantes de criação em volta da meia-noite de São Paulo (03:00 UTC). */
const CREATED = ['2026-11-01T02:59:59Z', '2026-11-01T03:00:00Z', '2026-12-01T02:30:00Z', '2026-12-10T15:00:00Z', '2026-12-22T02:59:59Z', '2026-12-22T03:00:00Z', '2026-03-05T12:00:00Z'];

describeWithDatabase('F6-FIX-PERF: consulta antiga = consulta nova no financeiro do resumo (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  /** O dia em que o serviço diz que está: um dia fixo, para o estorno não depender de quando o teste roda. */
  const AFTER = '2026-12-26';
  let serviceDay = AFTER;
  const ledger = () => new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined, now: () => new Date(`${serviceDay}T15:00:00.000Z`) }));
  const companies: Scope[] = [];
  const restricted = { centers: [] as string[], accounts: [] as string[] };

  const inCompany = <T>(scope: Scope, work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work);
  /** O mesmo retrato do relatório: READ ONLY REPEATABLE READ, com o RLS da empresa. */
  const read = <T>(scope: Scope, work: (tx: DatabaseTransaction) => Promise<T>) =>
    postgresReportReadExecutor(database).run({ ...scope, businessUnitIds: 'all', statementTimeoutMs: 15_000 }, ({ tx }) => work(tx));

  async function fill(scope: Scope): Promise<void> {
    await inCompany(scope, (tx) => provisionFinanceDefaults(tx, scope));
    const setup = new DrizzleFinanceSetupRepository();
    const service = ledger();
    const center = async (name: string) => (await inCompany(scope, (tx) => setup.saveCostCenter(tx, scope, { name }, actor.actorId))).id;
    const account = async (name: string) => (await inCompany(scope, (tx) => setup.saveBankAccount(tx, scope, { name, kind: 'corrente', openingDate: '2020-01-01', openingBalanceCents: 0 }, actor.actorId))).id;
    const centers = [await center('Centro 1 SINTETICO'), await center('Centro 2 SINTETICO')] as const;
    const accounts = [await account('Conta 1 SINTETICO'), await account('Conta 2 SINTETICO')] as const;
    restricted.centers.push(centers[0]);
    restricted.accounts.push(accounts[0]);
    const partyId = randomUUID();
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['customer', 'supplier'], 'Pessoa SINTETICO Ltda', 'cnpj', $4, 'u-ana', 'teste:fixperf', 'teste:fixperf')`,
    [partyId, scope.tenantId, scope.companyId, `${randomInt(100_000, 999_999)}${randomInt(100_000, 999_999)}${randomInt(10, 99)}`]);

    let serial = 0;
    for (const direction of ['receber', 'pagar'] as const) for (const ending of ENDINGS) for (const round of [0, 1]) {
      serial += 1;
      const cents = 10_000 + serial * 137;
      const categoryId = defaultCategoryId(scope, direction === 'receber' ? 'servicos' : 'aluguel');
      // Rateio: num centro só, no outro, nos dois, ou sem centro. Duas parcelas; o fim vale para a primeira.
      const split = [[[centers[0], cents]], [[centers[1], cents]], [[centers[0], 5_000], [centers[1], cents - 5_000]], [[undefined, cents]], [[centers[0], cents]]][serial % 5] as Array<[string | undefined, number]>;
      const expected = [undefined, accounts[0], accounts[1]][serial % 3];
      const document = await inCompany(scope, (tx) => service.createDocument(tx, actor, scope, {
        direction, partyId, description: `Título ${serial} SINTETICO`, competenceDate: '2026-11-01', origin: 'manual', ownerId: OWNERS[(serial + round) % 2]!,
        allocations: split.map(([costCenterId, amountCents]) => ({ categoryId, ...(costCenterId ? { costCenterId } : {}), amountCents })),
        installments: [{ dueDate: ['2026-11-20', '2026-12-18', '2026-12-19', '2026-12-28'][serial % 4]!, amountCents: cents - 4_000 }, { dueDate: '2027-01-15', amountCents: 4_000 }],
        ...(expected ? { expectedBankAccountId: expected } : {}), idempotencyKey: `fixperf-${randomUUID()}`,
      }));
      const installmentId = document.installments[0]!.id;
      const pay = (principalCents: number, paidOn: string) => inCompany(scope, (tx) => service.settle(tx, actor, scope, {
        installmentId, paidOn, bankAccountId: accounts[serial % 2]!, method: 'pix', principalCents, source: 'manual', idempotencyKey: `fixperf-${randomUUID()}`,
      }));
      const made: string[] = [];
      let left = cents - 4_000;
      for (const [index, [share, day]] of ending.pays.entries()) {
        const last = index === ending.pays.length - 1 && ending.pays.reduce((sum, item) => sum + item[0], 0) >= 1;
        const amount = last ? left : Math.floor((cents - 4_000) * share);
        left -= amount;
        made.push((await pay(amount, day)).settlement.id);
      }
      serviceDay = ending.undoOn ?? AFTER;
      for (const settlementId of ending.undo === 'todas' ? made : ending.undo === 'ultima' ? made.slice(-1) : []) {
        await inCompany(scope, (tx) => service.reverseSettlement(tx, actor, scope, { settlementId, reason: 'Estorno SINTETICO', idempotencyKey: `fixperf-${randomUUID()}` }));
      }
      serviceDay = AFTER;
      if (ending.again) await pay(cents - 4_000, ending.again);
      if (ending.cancel) await inCompany(scope, (tx) => service.cancelInstallments(tx, actor, scope, { installmentIds: [installmentId], reason: 'Cancelado SINTETICO' }));
      if (ending.noCash) {
        const paidOn = ending.noCash;
        await inCompany(scope, (tx) => service.recordNoCashSettlement(tx, actor, scope, {
          id: randomUUID(), installmentId, source: 'devolucao', sourceRef: randomUUID(), amountCents: cents - 4_000, paidOn, categoryKey: FINANCE_SYSTEM_CATEGORIES.returns.key,
          event: ({ settlement, document: row, entries }) => buildAccountingEvent(scope, {
            type: 'finance.settlement.created', occurredOn: settlement.paidOn, competence: settlement.paidOn.slice(0, 7),
            source: { domain: 'finance', entity: 'fin_settlements', entityId: settlement.id, eventId: settlement.id }, direction: row.direction,
            lines: entries.map((entry) => ({ role: 'desconto' as const, amountCents: entry.amountCents, basis: entry.basis, categoryId: entry.categoryId, costCenterId: entry.costCenterId, bankAccountId: null, ledgerEntryId: entry.id })),
            refs: { documentId: row.id, installmentIds: [settlement.installmentId], settlementId: settlement.id, partyId: row.partyId, origin: 'devolucao' },
            actor: { actorId: actor.actorId, actorKind: 'system' }, auditAction: 'finance.settlement.create',
          }),
        }));
      }
    }
    // O dia em que o título nasceu é o do relógio do banco: aqui ele é espalhado, só neste banco descartável.
    await admin.query('BEGIN');
    await adminCompanyScope(admin, scope);
    await admin.query('ALTER TABLE public.fin_documents DISABLE TRIGGER USER');
    await admin.query(`UPDATE public.fin_documents AS d SET created_at = ($3::text[])[1 + n.pos % ${CREATED.length}]::timestamptz
      FROM (SELECT id, (row_number() OVER (ORDER BY created_at, id))::int AS pos FROM public.fin_documents WHERE tenant_id = $1 AND company_id = $2) AS n WHERE n.id = d.id`,
    [scope.tenantId, scope.companyId, CREATED]);
    await admin.query('ALTER TABLE public.fin_documents ENABLE TRIGGER USER');
    await admin.query('COMMIT');
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '30000' })));
    companies.push(...(await createTenantWithCompanies(admin, 'fixperf', 2)).scopes as Scope[]);
    for (const scope of companies) await fill(scope);
  }, 300_000);

  // O razão é só-inserção e o inquilino é aleatório: o banco descartável é apagado no fim da tarefa.
  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  /** Quem olha: dono, "só os seus", uma direção só, centros e contas restritos (com lista, lista vazia e tudo junto). */
  const viewers = (index: number): Array<[string, TitleViews]> => {
    const centers: TitleVisibility = { costCenterIds: [restricted.centers[index]!], bankAccountIds: 'all' };
    const accounts: TitleVisibility = { costCenterIds: 'all', bankAccountIds: [restricted.accounts[index]!] };
    const own = (ownerId: string): TitleVisibility => ({ ...ALL, ownerId });
    return [
      ['dono', { receber: ALL, pagar: ALL }], ['só os da Ana', { receber: own('u-ana'), pagar: own('u-ana') }], ['Ana a receber, tudo a pagar', { receber: own('u-ana'), pagar: ALL }],
      ['só a receber', { receber: ALL, pagar: null }], ['só a pagar', { receber: null, pagar: own('u-bia') }], ['nenhuma direção', { receber: null, pagar: null }],
      ['centro 1', { receber: centers, pagar: centers }], ['centro nenhum', { receber: { ...ALL, costCenterIds: [] }, pagar: { ...ALL, costCenterIds: [] } }],
      ['conta 1', { receber: accounts, pagar: accounts }], ['conta nenhuma', { receber: { ...ALL, bankAccountIds: [] }, pagar: { ...ALL, bankAccountIds: [] } }],
      ['centro 1 a receber, conta 1 da Bia a pagar', { receber: centers, pagar: { ...accounts, ownerId: 'u-bia' } }], ['ninguém', { receber: own('u-inexistente'), pagar: own('u-inexistente') }],
    ];
  };
  const eachCase = async (check: (tx: DatabaseTransaction, scope: Scope, period: { from: string; to: string }, views: TitleViews, name: string) => Promise<void>) => {
    for (const [index, scope] of companies.entries()) for (const [viewer, views] of viewers(index)) {
      await read(scope, async (tx) => { for (const period of PERIODS) await check(tx, scope, period, views, `empresa ${index + 1}, ${viewer}, ${period.from} a ${period.to}`); });
    }
  };

  it('conferência (fonte bruta): recebido, em aberto, vencido e faturas do período', async () => {
    const seen = new Set<string>();
    await eachCase(async (tx, scope, period, views, name) => {
      const query = { ...scope, timeZone: ZONE, today: TODAY, now: NOW, ...period, ownerId: null, businessUnitIds: null, titles: views };
      const before = await legacyRawFinance(tx, query);
      expect(await postgresOperationalRawReader(tx, 'financeiro', query), name).toEqual(before);
      seen.add(JSON.stringify(before));
    });
    // O cenário distingue os recortes: se tudo desse o mesmo número, a comparação não provaria nada.
    expect(seen.size).toBeGreaterThan(30);
  }, 120_000);

  it('resumo: recebido, em aberto e vencido como a lista de títulos e o Início somam', async () => {
    const seen = new Set<string>();
    await eachCase(async (tx, scope, period, views, name) => {
      if (views.receber === null) return;
      const cents = (days: ReadonlyArray<{ cents: number }>) => days.reduce((total, day) => total + day.cents, 0);
      const { sums } = await new DrizzleFinanceLedgerRepository().listTitles(tx, scope, { direction: 'receber', today: TODAY, page: 1, pageSize: 1 }, views.receber);
      const before = { receivedCents: cents(await legacyCashByDay(tx, scope, 'receber', views.receber, period)), openCents: sums.openCents, overdueCents: sums.overdueCents };
      expect(await postgresOperationalSummaryReader.receivables(tx, { ...scope, timeZone: ZONE, today: TODAY, period, businessUnitIds: null }, views.receber), name).toEqual(before);
      expect(cents(await new PostgresDashboardSettled().settledByDay(tx, scope, 'receber', views.receber, period)), `Início, ${name}`).toBe(before.receivedCents);
      seen.add(JSON.stringify(before));
    });
    expect(seen.size).toBeGreaterThan(15);
  }, 120_000);

  it('faturas do período: a contagem do resumo vale para as mesmas parcelas da lista exportada, uma a uma', async () => {
    let compared = 0;
    await eachCase(async (tx, scope, period, views, name) => {
      const input = { ...scope, timeZone: ZONE, period };
      const ids = async (from: typeof periodTitlesFromWhere) => (await tx.execute(sql`SELECT i.id::text AS id ${from(input, views)} ORDER BY i.id`)).rows;
      const before = await ids(legacyPeriodTitlesFromWhere);
      expect(await ids(periodTitlesFromWhere), name).toEqual(before);
      expect(await ids(periodTitlesCountFromWhere), name).toEqual(before);
      expect(await postgresOperationalSummaryReader.periodTitlesCount(tx, { ...input, today: TODAY, businessUnitIds: null }, views), name).toBe(before.length);
      compared += before.length;
    });
    expect(compared).toBeGreaterThan(500);
  }, 120_000);

  it('FIX-PERF-2: prazos dos indicadores (PMR e PMP): as duas direções numa leitura só dão o mesmo que uma de cada vez e que a regra escrita por extenso', async () => {
    const seen = new Set<string>();
    for (const [index, scope] of companies.entries()) await read(scope, async (tx) => {
      for (const period of PERIODS) {
        const name = `empresa ${index + 1}, ${period.from} a ${period.to}`;
        const both = await postgresKpisReader.bothSettlements!(tx, { ...scope, ...period });
        for (const direction of ['receber', 'pagar'] as const) {
          const before = await referenceKpiSettlements(tx, { ...scope, ...period, direction });
          expect(both[direction], `${direction}, ${name}`).toEqual(before);
          expect(await postgresKpisReader.settlements(tx, { ...scope, ...period, direction }), `${direction}, ${name}`).toEqual(before);
          seen.add(JSON.stringify(before));
        }
        if (period.from === '2026-01-01') expect(both.receber.advanceCount, name).toBeGreaterThan(0);
      }
    });
    expect(seen.size).toBeGreaterThan(8);
  }, 120_000);

  it('prazos com estorno (R-DIN-04), em números feitos à mão: dentro do período não conta; depois dele não muda o período; de antes dele sai no dia do estorno', async () => {
    const [scope] = (await createTenantWithCompanies(admin, 'fixperf-estorno', 1)).scopes as Scope[];
    await inCompany(scope!, (tx) => provisionFinanceDefaults(tx, scope!));
    const service = ledger();
    const account = (await inCompany(scope!, (tx) => new DrizzleFinanceSetupRepository().saveBankAccount(tx, scope!, { name: 'Conta SINTETICO', kind: 'corrente', openingDate: '2020-01-01', openingBalanceCents: 0 }, actor.actorId))).id;
    // Emissão em 01/11: pago em 05/12 são 34 dias; em 10/12, 39; em 12/12, 41; em 15/11, 14.
    const cases = [['2026-12-05', 10_000, null], ['2026-12-10', 20_000, '2026-12-20'], ['2026-12-12', 30_000, '2026-12-23'], ['2026-11-15', 40_000, '2026-12-18']] as const;
    for (const [paidOn, cents, undoneOn] of cases) {
      const title = await inCompany(scope!, (tx) => service.createDocument(tx, actor, scope!, {
        direction: 'receber', description: 'Título SINTETICO', competenceDate: '2026-11-01', origin: 'manual', ownerId: OWNERS[0], allocations: [{ categoryId: defaultCategoryId(scope!, 'servicos'), amountCents: cents }],
        installments: [{ dueDate: '2026-12-18', amountCents: cents }], idempotencyKey: `fixperf-${randomUUID()}`,
      }));
      const { settlement } = await inCompany(scope!, (tx) => service.settle(tx, actor, scope!, {
        installmentId: title.installments[0]!.id, paidOn, bankAccountId: account, method: 'pix', principalCents: cents, source: 'manual', idempotencyKey: `fixperf-${randomUUID()}`,
      }));
      if (undoneOn === null) continue;
      serviceDay = undoneOn;
      await inCompany(scope!, (tx) => service.reverseSettlement(tx, actor, scope!, { settlementId: settlement.id, reason: 'Estorno SINTETICO', idempotencyKey: `fixperf-${randomUUID()}` }));
      serviceDay = AFTER;
    }
    const facts = (byDays: ReadonlyArray<readonly [number, number]>, totalCents: number, earlierReversals: number) =>
      ({ byDays: byDays.map(([days, valueCents]) => ({ days, valueCents })), advanceCents: 0, advanceCount: 0, earlierReversals, totalCents });
    const expected = [
      ['2026-11-01', '2026-11-30', facts([[14, 40_000]], 40_000, 0)],
      ['2026-12-01', '2026-12-21', facts([[14, -40_000], [34, 10_000], [41, 30_000]], 0, 1)],
      ['2026-12-22', '2026-12-31', facts([[41, -30_000]], -30_000, 1)],
      ['2026-01-01', '2026-12-31', facts([[34, 10_000]], 10_000, 0)],
    ] as const;
    await read(scope!, async (tx) => {
      for (const [from, to, wanted] of expected) {
        const query = { ...scope!, from, to, direction: 'receber' as const };
        expect(await postgresKpisReader.settlements(tx, query), `${from} a ${to}`).toEqual(wanted);
        expect((await postgresKpisReader.bothSettlements!(tx, query)).receber, `as duas direções, ${from} a ${to}`).toEqual(wanted);
        expect(await referenceKpiSettlements(tx, query), `regra por extenso, ${from} a ${to}`).toEqual(wanted);
      }
    });
  }, 120_000);
});
