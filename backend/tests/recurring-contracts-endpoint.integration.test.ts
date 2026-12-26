import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import {
  ContractApiError,
  ContractsService,
  postgresContractLookups,
  postgresContractsStore,
  postgresIndexProjection,
} from '../api/src/recurring-contracts/contracts.service.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { ContractsContext } from '../api/src/recurring-contracts/contracts.service.js';

/*
 * F2-D3 no Postgres real (migrações até 20261202001450, banco descartável dz23_f2_d3), como dz23_app:
 *   - o gatilho trg_sales_contracts_guard (achado da auditoria) recusa no BANCO transição fora da
 *     tabela — encerrado → ativo, ativo → rascunho — mesmo por UPDATE direto do app e do migrador,
 *     com 23514 CONTRACT_TRANSITION_INVALID; chave do contrato (número) imutável até para o migrador;
 *   - serviço: número da sequência "contrato" sem buraco, idempotência por chave, auditoria com a
 *     transação do contrato;
 *   - mudar o valor de contrato ativo não altera a competência já gerada (linha de
 *     sales_contract_billings intacta, ao centavo);
 *   - duas ativações simultâneas do mesmo contrato → uma vence, a outra recebe 409, uma auditoria;
 *   - prévia com o acumulado dos últimos 12 meses CONHECIDOS lido do cache index_rates (D2) como
 *     dz23_app, sem chamar o Banco Central; índice sem 12 meses → "sem índice ainda".
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-d3-${randomUUID()}`;
const companyA = `empresa-a-${randomUUID()}`;
const scope = { tenantId, companyId: companyA };
/** "Hoje" em 2002: a janela da projeção (2000-01 a 2001-12) não colide com índice de verdade. */
const TODAY = '2002-01-15';
const IPCA_MONTHS = Array.from({ length: 12 }, (_, index) => {
  const month = 12 + index; // 2000-12 .. 2001-11
  return `${2000 + Math.floor((month - 1) / 12)}-${String(((month - 1) % 12) + 1).padStart(2, '0')}`;
});

type PgError = { code?: string; message?: string; cause?: { code?: string; message?: string } };

describeWithDatabase('F2-D3: contratos recorrentes no PostgreSQL (gatilho de estado, serviço e prévia)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let service: ContractsService<DatabaseTransaction>;
  let party: string;
  let item: string;
  const events: Array<{ event: AuditEvent; inTransaction: boolean }> = [];

  const context = (): ContractsContext => ({
    scope,
    actorId: 'user-d3-dono',
    audit: async (event, transaction) => { events.push({ event, inTransaction: transaction !== undefined }); },
    authorize: () => undefined,
  });

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_POOL_MAX: '6',
      DATABASE_CONNECTION_TIMEOUT: '10000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    service = new ContractsService<DatabaseTransaction>({
      store: postgresContractsStore(database),
      lookups: postgresContractLookups(database),
      indexProjection: postgresIndexProjection(database),
      today: () => TODAY,
      now: () => new Date('2002-01-15T12:00:00.000Z'),
    });
    await cleanup();
    party = (await admin.query<{ id: string }>(
      `INSERT INTO public.parties (tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
       VALUES ($1, $2, 'pj', ARRAY['customer'], 'Academia Movimento Ltda', 'u', 'u', 'u') RETURNING id`, [tenantId, companyA],
    )).rows[0]!.id;
    item = (await admin.query<{ id: string }>(
      `INSERT INTO public.catalog_items (tenant_id, company_id, type, format, name, sku, unit, owner_id)
       VALUES ($1, $2, 'servico', 'simples', 'Mensalidade', $3, 'UN', 'u') RETURNING id`, [tenantId, companyA, `MENS-${randomUUID().slice(0, 8)}`],
    )).rows[0]!.id;
    for (const month of IPCA_MONTHS) {
      await admin.query(
        `INSERT INTO public.index_rates (index_code, month, percent, source) VALUES ('ipca', $1, 0.5, 'simulador')`, [month],
      );
    }
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await admin.query(`DELETE FROM public.index_rates WHERE index_code = 'ipca' AND month = ANY($1::text[])`, [IPCA_MONTHS]);
    for (const table of ['sales_contract_adjustments', 'sales_contract_billings', 'sales_contract_items', 'sales_contracts', 'document_sequences', 'catalog_items', 'parties']) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
    }
  }

  function newContract(overrides: Record<string, unknown> = {}) {
    return service.create(context(), {
      idempotencyKey: `chave-${randomUUID()}`,
      partyId: party,
      items: [{ itemId: item, quantity: '1', unitPriceCents: 100_000 }],
      billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2002-02-01', end: { mode: 'sem_fim' }, paymentMethod: 'boleto' },
      adjustment: { mode: 'indice', index: 'ipca', month: 2 },
      ...overrides,
    });
  }

  /** UPDATE direto como dz23_app, no escopo da empresa (RLS), devolvendo o erro do banco. */
  async function appUpdate(statement: ReturnType<typeof sql>): Promise<PgError | null> {
    return database.withTenantScope(scope, (tx) => tx.execute(statement)).then(() => null, (error: PgError) => error.cause ?? error);
  }

  it('o banco recusa transição fora da tabela (dz23_app e migrador) e número que muda', async () => {
    const contract = await newContract();
    await service.activate(context(), contract.id);
    await service.end(context(), contract.id, { date: '2002-02-01' });

    const back = await appUpdate(sql`UPDATE public.sales_contracts SET status = 'ativo', ended_on = NULL WHERE id = ${contract.id}`);
    expect(back).toEqual(expect.objectContaining({ code: '23514', message: 'CONTRACT_TRANSITION_INVALID' }));

    const other = await newContract();
    await service.activate(context(), other.id);
    const toDraft = await appUpdate(sql`UPDATE public.sales_contracts SET status = 'rascunho' WHERE id = ${other.id}`);
    expect(toDraft).toEqual(expect.objectContaining({ code: '23514', message: 'CONTRACT_TRANSITION_INVALID' }));
    expect(await appUpdate(sql`UPDATE public.sales_contracts SET status = 'suspenso' WHERE id = ${other.id}`)).toBeNull();
    expect(await appUpdate(sql`UPDATE public.sales_contracts SET status = 'ativo' WHERE id = ${other.id}`)).toBeNull();

    const asMigrator = await admin.query(`UPDATE public.sales_contracts SET status = 'ativo' WHERE id = $1`, [contract.id]).then(() => null, (error: PgError) => error);
    expect(asMigrator).toEqual(expect.objectContaining({ code: '23514', message: 'CONTRACT_TRANSITION_INVALID' }));
    const renumber = await admin.query(`UPDATE public.sales_contracts SET number = number + 1000 WHERE id = $1`, [contract.id]).then(() => null, (error: PgError) => error);
    expect(renumber).toEqual(expect.objectContaining({ code: '42501', message: 'CONTRACT_KEY_IMMUTABLE' }));

    const rows = await admin.query<{ status: string }>(`SELECT status FROM public.sales_contracts WHERE id = $1`, [contract.id]);
    expect(rows.rows[0]!.status).toBe('encerrado');
  });

  it('número da sequência "contrato" sem buraco, mesma chave devolve o mesmo contrato e a auditoria tem a transação', async () => {
    events.length = 0;
    const key = `chave-${randomUUID()}`;
    const input = {
      idempotencyKey: key,
      partyId: party,
      items: [{ itemId: item, quantity: '2', unitPriceCents: 12_345 }],
      billing: { frequency: 'mensal' as const, dayOfMonth: 31, startDate: '2002-01-31' },
    };
    const first = await service.create(context(), input);
    const again = await service.create(context(), input);
    expect(again.id).toBe(first.id);
    expect(first).toEqual(expect.objectContaining({ status: 'rascunho', amountCents: 24_690 }));
    const next = await newContract();
    expect(next.number).toBe(first.number + 1);
    expect(events.filter(({ event }) => event.action === 'contract.create').map(({ inTransaction }) => inTransaction)).toEqual([true, true]);
  });

  it('mudar o valor de contrato ativo não altera a competência já gerada', async () => {
    const contract = await newContract();
    await service.activate(context(), contract.id);
    const store = postgresContractsStore(database);
    await database.withTenantScope(scope, async (tx) => {
      await store.repository.insertBillingOnce(tx, scope, { contractId: contract.id, competence: '2002-02', dueDate: '2002-02-10', amountCents: 100_000 }, 'gerador');
      await store.repository.update(tx, scope, contract.id, { billingsGenerated: 1, nextBillingDate: '2002-03-10' }, 'gerador');
    });
    events.length = 0;
    const changed = await service.update(context(), contract.id, { items: [{ itemId: item, quantity: '1', unitPriceCents: 150_050 }], version: (await service.get(scope, contract.id))!.version });
    expect(changed.amountCents).toBe(150_050);
    const billing = await admin.query<{ amount: string; competence: string }>(
      `SELECT amount::text, competence FROM public.sales_contract_billings WHERE contract_id = $1`, [contract.id],
    );
    expect(billing.rows).toEqual([{ amount: '1000.00', competence: '2002-02' }]);
    const detail = await service.detail(scope, (await service.get(scope, contract.id))!);
    expect(detail.next).toEqual(expect.objectContaining({ competence: '2002-03', amountCents: 150_050 }));
    const update = events.find(({ event }) => event.action === 'contract.update');
    expect(update?.event.after).toEqual(expect.objectContaining({ effectiveFromCompetence: '2002-03', amountCents: 150_050 }));
    expect(update?.inTransaction).toBe(true);
  });

  it('duas ativações simultâneas: uma vence, a outra recebe 409, uma só auditoria', async () => {
    const contract = await newContract();
    events.length = 0;
    const results = await Promise.allSettled([service.activate(context(), contract.id), service.activate(context(), contract.id)]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(ContractApiError);
    expect((rejected[0]!.reason as ContractApiError).statusCode).toBe(409);
    expect(events.filter(({ event }) => event.action === 'contract.activate')).toHaveLength(1);
  });

  it('prévia: reajuste IPCA com o acumulado dos últimos 12 meses conhecidos do cache; INPC sem índice ainda', async () => {
    const ipca = await newContract();
    const preview = await service.preview(scope, ipca, 13);
    expect(preview).toHaveLength(13);
    expect(preview[0]).toEqual({ dueDate: '2002-02-10', competence: '2002-02', amountCents: 100_000, projected: false });
    expect(preview[12]).toEqual({
      dueDate: '2003-02-10',
      competence: '2003-02',
      amountCents: 106_168,
      projected: true,
      adjustment: { mode: 'indice', index: 'ipca', percent: '6.167781', basedOn: { from: '2000-12', to: '2001-11' } },
    });
    const inpc = await newContract({ adjustment: { mode: 'indice', index: 'inpc', month: 2 } });
    const withoutIndex = await service.preview(scope, inpc, 13);
    expect(withoutIndex[12]).toEqual(expect.objectContaining({
      competence: '2003-02', amountCents: 100_000, projected: true,
      adjustment: expect.objectContaining({ percent: null, note: 'sem índice ainda' }),
    }));
  });
});
