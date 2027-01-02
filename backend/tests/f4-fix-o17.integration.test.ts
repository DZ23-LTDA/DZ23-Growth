import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { postgresEstablishmentBackend } from '../api/src/establishments/establishment.service.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultBankAccountId, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { postgresCertificateStore, withCertificateRemovalGuard } from '../api/src/fiscal/certificates/index.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { FiscalProfileService } from '../api/src/fiscal/profile/fiscal-profile.service.js';
import { postgresFiscalProfileBackend } from '../api/src/fiscal/profile/fiscal-profile.repository.js';
import { createFiscalProviderRouter } from '../api/src/fiscal/providers/router.js';
import { establishmentsFromBackend, profilesFromService } from '../api/src/fiscal/providers/routing-sources.js';
import { SettlementLinkConsumer, postgresFiscalFinanceContract, postgresSettlementConsumerBackend } from '../api/src/fiscal/settlement/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { businessToday } from '../shared/src/finance.js';
import { validEnv } from './helpers/env.js';
import { FakeFiscalProvider, SINTETICO_CONNECTION_REF, fakeComposer, fakeOrigins, fakeQuota, emissionClock } from './helpers/fiscal-issuance-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { FiscalOriginReader } from '../api/src/fiscal/issuance/index.js';
import type { EstablishmentRowsSource } from '../api/src/fiscal/providers/routing-sources.js';

/*
 * F4-FIX-O17 no Postgres real (banco descartável dz23_fixo17, todas as migrações), como dz23_app:
 *   - item 1 (M-1): duas emissões ao mesmo tempo num pool de 2 conexões, com o roteador de emissores e a guarda do certificado
 *     lendo do banco (estabelecimento, perfil fiscal, certificado). Uma barreira na leitura da origem faz as duas segurarem uma
 *     conexão ao mesmo tempo: antes, cada uma pedia a 2ª conexão com a transação da emissão aberta e as duas esperavam até o tempo
 *     de conexão esgotar; agora o emissor e a guarda são resolvidos fora da transação e as duas notas saem;
 *   - item 2: o cursor `fiscal-liquidacao` não pula a baixa gravada por uma transação ainda aberta (seq menor que outra já
 *     confirmada) e um título com erro de banco fica num ponto de salvamento (a página segue) e, depois de 3 rodadas, para trás.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const auditRequest = { id: 'req-f4-fix-o17', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
const SALE_ACTOR: FinanceActor = { actorId: 'sistema:venda-SINTETICO', access: 'system', via: 'venda' };
const API_ACTOR: FinanceActor = { actorId: 'pessoa-SINTETICO', access: 'system', via: 'api' };
type Scope = { tenantId: string; companyId: string; establishmentId: string };

/** Origem SINTETICA cuja leitura espera as duas emissões chegarem (cada uma com a conexão da transação de leitura presa). */
function originsWithBarrier(parties: number): FiscalOriginReader {
  const base = fakeOrigins();
  let arrived = 0;
  let open!: () => void;
  const all = new Promise<void>((resolve) => { open = resolve; });
  return {
    async read(tx, scope, origin, actor) {
      arrived += 1;
      if (arrived <= parties) {
        if (arrived === parties) open();
        // FIX-O18 (S2): sem a outra em 5 s, a barreira FALHA — o teste não pode passar sem concorrência real (nem travar).
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([all, new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('BARREIRA_SEM_CONCORRENCIA: a outra emissão não chegou à leitura da origem em 5 s')), 5_000);
          })]);
        } finally {
          clearTimeout(timer);
        }
      }
      return base.read(tx, scope, origin, actor);
    },
  };
}

type ConsumerBackend = ReturnType<typeof postgresSettlementConsumerBackend>;

/**
 * Junção F5 O9 (intermitência: 2 de 19 cópias limpas, `blocked` [false, false, false] no lugar de [true, true, false]). O limite
 * seguro do cursor lê o retrato do SERVIDOR inteiro (`pg_current_snapshot()`): uma transação de escrita aberta em QUALQUER banco do
 * mesmo Postgres (outra suíte, outra cópia, outro agente rodando ao mesmo tempo) segura o cursor na rodada — em produção é o certo
 * (uma rodada de atraso, sem pular evento), mas o resultado destes testes dependia de ninguém mais estar escrevendo no servidor
 * (reproduzido com uma transação aberta no banco `postgres`: as duas conferências do item 2 falham). Aqui o retrato é o real (o
 * `seq` visível, a barreira e a regra da marca são os do banco) e só as transações DESTE teste, registradas em `own`, contam como
 * abertas. O consumidor ganha também um backend próprio (estado do limite seguro e das tentativas não vaza de um teste ao outro).
 */
function ownTransactionsWatermark(backend: ConsumerBackend, own: ReadonlySet<string>): ConsumerBackend {
  return {
    ...backend,
    async eventWatermark(scope, cursor) {
      const real = await backend.eventWatermark(scope, cursor);
      const result = await backend.transaction(scope, (tx) => tx.execute(sql`SELECT x::text AS xid FROM pg_catalog.pg_snapshot_xip(pg_catalog.pg_current_snapshot()) AS x`));
      const open = (result.rows as Array<{ xid: string }>).map((row) => row.xid).filter((xid) => own.has(xid));
      const xmin = open.reduce((lowest, xid) => (BigInt(xid) < BigInt(lowest) ? xid : lowest), real.barrier);
      return { ...real, xmin };
    },
  };
}

describeWithDatabase('F4-FIX-O17: emissão sem segunda conexão e cursor da liquidação no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let small: DatabaseService;
  let ledger: FinanceLedgerService<DatabaseTransaction>;
  let company: Scope;

  async function newCompany(cnpj: string): Promise<Scope> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO FIX-O17', 'active')",
      [companyId, tenantId, `company-fixo17-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO', $3, 'America/Sao_Paulo', 'teste:fix-o17') RETURNING id::text AS id`, [tenantId, companyId, cnpj]);
    const scope = { tenantId, companyId, establishmentId: establishment.rows[0]!.id };
    await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    return scope;
  }

  async function saleTitle(scope: Scope) {
    const saleId = randomUUID();
    return database.withTenantScope(scope, (tx) => ledger.createDocument(tx, SALE_ACTOR, scope, {
      direction: 'receber', description: 'Venda SINTETICO FIX-O17', competenceDate: '2026-12-10', origin: 'venda', originRef: saleId, ownerId: 'dono-1',
      allocations: [{ categoryId: defaultCategoryId(scope, 'servicos'), amountCents: 10_000 }],
      installments: [{ dueDate: '2027-01-10', amountCents: 10_000 }], idempotencyKey: `venda-fixo17-${saleId}`,
    }));
  }

  const settle = (tx: DatabaseTransaction, scope: Scope, installmentId: string) => ledger.settle(tx, API_ACTOR, scope, {
    installmentId, paidOn: businessToday(), bankAccountId: defaultBankAccountId(scope), method: 'pix', principalCents: 10_000, fineCents: 0, interestCents: 0,
    discountCents: 0, source: 'manual', idempotencyKey: `baixa-fixo17-${installmentId}`,
  });

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    // O pool pequeno do worker: 2 conexões; pedir conexão espera no máximo 3 s.
    small = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '2', DATABASE_CONNECTION_TIMEOUT: '3000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    const audit = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({
      audit: (event, tx, actor) => audit.recordInTransaction(auditRequest, { ...event, actorId: actor.actorId }, tx),
    }));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO FIX-O17', 'active')", [tenantId, `tenant-fixo17-${tenantId}`]);
    company = await newCompany('12345678000195');
  }, 60_000);

  afterAll(async () => {
    await small?.shutdown().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('item 1: duas emissões ao mesmo tempo num pool de 2 conexões saem as duas (emissor e certificado lidos fora da transação)', async () => {
    const clock = { now: () => new Date() };
    const provider = new FakeFiscalProvider();
    const establishments = establishmentsFromBackend(postgresEstablishmentBackend(small) as unknown as EstablishmentRowsSource);
    const router = createFiscalProviderRouter({
      providers: { get: () => provider, isSimulator: () => true },
      connections: { credential: async () => ({ apiKey: 'chave-SINTETICO-nao-real', connectionRef: SINTETICO_CONNECTION_REF }) },
      establishments,
      profiles: profilesFromService(new FiscalProfileService({ backend: postgresFiscalProfileBackend(small), clock }), establishments, clock),
    });
    const composer = fakeComposer();
    const service = new FiscalIssuanceService({
      backend: postgresFiscalIssuanceBackend(small), origins: originsWithBarrier(2), composer, calculations: new PostgresTaxCalculationRepository(),
      providers: withCertificateRemovalGuard(router, postgresCertificateStore(small)), quota: fakeQuota(), clock: emissionClock,
    });
    const issue = () => service.issue(
      { tenantId: company.tenantId, companyId: company.companyId, actorId: 'dono-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined },
      { origin: { kind: 'manual', id: randomUUID() }, type: 'nfe', establishmentId: company.establishmentId, previewHash: composer.previewHash(), idempotencyKey: `chave-fixo17-${randomUUID()}` },
    );
    const settled = await Promise.allSettled([issue(), issue()]);
    const reasons = settled.map((result) => (result.status === 'rejected' ? String((result.reason as Error).message) : null));
    expect(reasons).toEqual([null, null]);
    expect(settled.map((result) => (result.status === 'fulfilled' ? result.value.document.status : null))).toEqual(['autorizada', 'autorizada']);
    expect(provider.issued).toHaveLength(2);
  }, 30_000);

  it('FIX-O18 (S2): a barreira sem a segunda emissão FALHA (o caso do pool de 2 não passa sem concorrência real)', async () => {
    const lonely = originsWithBarrier(2);
    await expect(lonely.read(undefined, company, { kind: 'manual', id: randomUUID() }, { actorId: 'dono-1' })).rejects.toThrow('BARREIRA_SEM_CONCORRENCIA');
  }, 15_000);

  it('item 2: a baixa de uma transação ainda aberta (seq menor) não é pulada pelo cursor fiscal-liquidacao', async () => {
    const first = await saleTitle(company);
    const second = await saleTitle(company);
    const seen: string[] = [];
    const own = new Set<string>();
    const contract = postgresFiscalFinanceContract({
      audit: async () => undefined, calculations: { get: async () => null },
    });
    const consumer = new SettlementLinkConsumer({
      backend: ownTransactionsWatermark(postgresSettlementConsumerBackend(database), own),
      service: { recomputeForFinanceDocument: async (tx, scope, id) => { seen.push(id); return contract.settlement.recomputeForFinanceDocument(tx, scope, id); } },
    });
    // Leva o cursor até o fim do que já existe (as vendas criadas acima).
    await consumer.run(company);
    seen.length = 0;

    // A baixa do 1º título fica com a transação aberta (seq menor); a do 2º confirma antes (seq maior, visível).
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let opened!: () => void;
    const isOpen = new Promise<void>((resolve) => { opened = resolve; });
    const slow = database.withTenantScope(company, async (tx) => {
      // A transação longa é DESTE teste: o retrato a vê aberta (o xid nasce aqui, antes da baixa).
      own.add(((await tx.execute(sql`SELECT pg_catalog.pg_current_xact_id()::text AS xid`)).rows[0] as { xid: string }).xid);
      await settle(tx, company, first.installments[0]!.id);
      opened();
      await gate;
    });
    try {
      await isOpen;
      await database.withTenantScope(company, (tx) => settle(tx, company, second.installments[0]!.id));
      const seqs = await admin.query<{ seq: string; title: string }>(`SELECT seq::text AS seq, payload -> 'refs' ->> 'documentId' AS title FROM accounting_events
        WHERE tenant_id = $1 AND company_id = $2 AND event_type = 'finance.settlement.created' ORDER BY seq`, [company.tenantId, company.companyId]);
      // Só a do 2º título está visível por enquanto.
      expect(seqs.rows.map((row) => row.title)).toEqual([second.document.id]);

      const during = await consumer.run(company);
      expect(during).toMatchObject({ events: 0, recomputed: 0, failed: 0 });
      expect(seen).toEqual([]);
    } finally {
      // A transação longa confirma (também quando uma conferência acima falha: nada fica aberto no banco).
      release();
      await slow;
    }
    const after = await consumer.run(company);
    expect(after).toMatchObject({ events: 2, failed: 0 });
    expect(seen).toEqual([first.document.id, second.document.id]);
    expect(await consumer.run(company)).toMatchObject({ events: 0 });
  }, 30_000);

  it('item 2: erro de banco num título fica no ponto de salvamento (a página continua) e, depois de 3 rodadas, o título fica para trás', async () => {
    const broken = await saleTitle(company);
    const fine = await saleTitle(company);
    const seen: string[] = [];
    const logs: Array<Record<string, unknown>> = [];
    const consumer = new SettlementLinkConsumer({
      // Nenhuma transação deste teste fica aberta entre as rodadas: a de outros bancos do servidor não segura o cursor.
      backend: ownTransactionsWatermark(postgresSettlementConsumerBackend(database), new Set()),
      service: {
        recomputeForFinanceDocument: async (tx, _scope, id) => {
          // Erro do banco (divisão por zero) só no título quebrado: sem o ponto de salvamento, a transação da página abortaria.
          if (id === broken.document.id) await (tx as DatabaseTransaction).execute(sql`SELECT 1 / 0`);
          seen.push(id);
          return 0;
        },
      },
      logger: { error: (context) => { logs.push(context); } },
    });
    await consumer.run(company);
    seen.length = 0;
    await database.withTenantScope(company, (tx) => settle(tx, company, broken.installments[0]!.id));
    await database.withTenantScope(company, (tx) => settle(tx, company, fine.installments[0]!.id));
    const rounds = [await consumer.run(company), await consumer.run(company), await consumer.run(company)];
    expect(rounds.map((round) => round.blocked)).toEqual([true, true, false]);
    expect(rounds[2]).toMatchObject({ events: 2, failed: 1, skipped: 1 });
    expect(seen).toEqual([fine.document.id]);
    expect(logs.filter((entry) => entry.event === 'fiscal.settlement_link.gave_up')).toEqual([
      expect.objectContaining({ financeDocumentId: broken.document.id, code: '22012', attempts: 3 }),
    ]);
    const cursor = await admin.query<{ last_seq: string }>(`SELECT last_seq::text AS last_seq FROM accounting_event_cursors
      WHERE tenant_id = $1 AND company_id = $2 AND consumer = 'fiscal-liquidacao'`, [company.tenantId, company.companyId]);
    const last = await admin.query<{ seq: string }>(`SELECT max(seq)::text AS seq FROM accounting_events WHERE tenant_id = $1 AND company_id = $2
      AND event_type = 'finance.settlement.created'`, [company.tenantId, company.companyId]);
    expect(cursor.rows[0]!.last_seq).toBe(last.rows[0]!.seq);
  }, 30_000);
});
