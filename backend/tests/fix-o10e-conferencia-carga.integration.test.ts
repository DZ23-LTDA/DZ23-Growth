import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultBankAccountId, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { SettlementLinkConsumer, postgresSettlementConsumerBackend } from '../api/src/fiscal/settlement/index.js';
import { businessToday } from '../shared/src/finance.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyRequest } from 'fastify';
import type { AccountingEventWatermark } from '../api/src/accounting-events/event-cursor.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';

/*
 * FIX-O10E no Postgres real (banco descartável dz23_o10e, todas as migrações), como dz23_app: a conferência da liquidação
 * (`conferencia-liquidacao`, cursor `fiscal-liquidacao`) pode ficar ATRASADA PARA SEMPRE num Postgres com escrita contínua?
 *
 * O limite seguro (FIX-O17, `accounting-events/event-cursor.ts`) lê o retrato do SERVIDOR inteiro (`pg_current_snapshot()`):
 * com qualquer transação de escrita aberta em qualquer banco do mesmo Postgres, a rodada não anda até o maior `seq` visível; anda
 * até a MARCA de uma rodada anterior, desde que todas as transações que existiam quando a marca foi lida já tenham terminado
 * (`xmin` de agora ≥ `barrier` da marca). Aqui o retrato é o REAL (sem filtro de transações próprias, ao contrário do FIX-O17):
 *   - carga contínua: duas conexões abrem transações de escrita (com xid) sobrepostas, sem parar — em TODA leitura do retrato
 *     há transação aberta (`xmin < barrier`, conferido) — e mesmo assim o cursor alcança todas as baixas, rodada após rodada;
 *   - o único caso que segura o cursor é UMA transação que não termina: enquanto ela vive o cursor não passa (é a garantia de
 *     não pular evento), e anda na primeira rodada depois que ela termina;
 *   - o estado do limite seguro morre com o processo: um consumidor NOVO a cada rodada (o `--once` do e2e) nunca anda sob carga.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const auditRequest = { id: 'req-fix-o10e', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
const SALE_ACTOR: FinanceActor = { actorId: 'sistema:venda-SINTETICO', access: 'system', via: 'venda' };
const API_ACTOR: FinanceActor = { actorId: 'pessoa-SINTETICO', access: 'system', via: 'api' };
type Scope = { tenantId: string; companyId: string; establishmentId: string };
type ConsumerBackend = ReturnType<typeof postgresSettlementConsumerBackend>;

/** Cada transação da carga fica aberta HOLD_MS; a segunda conexão começa HOLD_MS/2 depois (sempre há uma aberta). */
const HOLD_MS = 600;
/** Intervalo entre rodadas (no ar são 10 min): maior que a vida de cada transação da carga. */
const ROUND_GAP_MS = 1_000;
/**
 * Teto de rodadas para alcançar o fim (o esperado é 2). Folga para transações de OUTROS bancos do mesmo servidor (outra suíte,
 * outro agente): elas também seguram a marca, mas terminam; só uma que dure mais que MAX_ROUNDS × ROUND_GAP_MS derrubaria a prova.
 */
const MAX_ROUNDS = 15;

/**
 * Escrita contínua no servidor: `clients` conexões, cada uma em laço BEGIN → `pg_current_xact_id()` (ganha xid, como uma escrita)
 * → espera HOLD_MS → COMMIT, defasadas para que sempre exista uma transação de escrita aberta.
 */
function continuousWriteLoad(url: string, clients = 2) {
  let running = true;
  const connections = Array.from({ length: clients }, () => new Client({ connectionString: url }));
  const loops = connections.map(async (client, index) => {
    await client.connect();
    await delay((HOLD_MS / clients) * index);
    while (running) {
      await client.query('BEGIN');
      await client.query('SELECT pg_catalog.pg_current_xact_id()');
      await delay(HOLD_MS);
      await client.query('COMMIT');
    }
  });
  return {
    /** Espera a carga estar de pé (todas as conexões já abriram a primeira transação). */
    ready: delay(HOLD_MS + 100),
    async stop() {
      running = false;
      await Promise.allSettled(loops);
      await Promise.allSettled(connections.map((client) => client.end()));
    },
  };
}

/** O backend real com as leituras do retrato registradas (mesmo objeto em todas as rodadas = mesmo estado, como o worker no ar). */
function recordingBackend(backend: ConsumerBackend, reads: AccountingEventWatermark[]): ConsumerBackend {
  return {
    ...backend,
    async eventWatermark(scope, cursor) {
      const seen = await backend.eventWatermark(scope, cursor);
      reads.push(seen);
      return seen;
    },
  };
}

describeWithDatabase('FIX-O10E: conferência da liquidação sob escrita contínua no Postgres (inanição?)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let ledger: FinanceLedgerService<DatabaseTransaction>;

  async function newCompany(cnpj: string): Promise<Scope> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO FIX-O10E', 'active')",
      [companyId, tenantId, `company-fixo10e-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO', $3, 'America/Sao_Paulo', 'teste:fix-o10e') RETURNING id::text AS id`, [tenantId, companyId, cnpj]);
    const scope = { tenantId, companyId, establishmentId: establishment.rows[0]!.id };
    await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    return scope;
  }

  /** Título de venda SINTETICO (R$ 100,00 em centavos) já baixado: o evento `finance.settlement.created` fica visível. */
  async function settledTitle(scope: Scope): Promise<string> {
    const saleId = randomUUID();
    const title = await database.withTenantScope(scope, (tx) => ledger.createDocument(tx, SALE_ACTOR, scope, {
      direction: 'receber', description: 'Venda SINTETICO FIX-O10E', competenceDate: '2026-12-10', origin: 'venda', originRef: saleId, ownerId: 'dono-1',
      allocations: [{ categoryId: defaultCategoryId(scope, 'servicos'), amountCents: 10_000 }],
      installments: [{ dueDate: '2027-01-10', amountCents: 10_000 }], idempotencyKey: `venda-fixo10e-${saleId}`,
    }));
    await database.withTenantScope(scope, (tx) => ledger.settle(tx, API_ACTOR, scope, {
      installmentId: title.installments[0]!.id, paidOn: businessToday(), bankAccountId: defaultBankAccountId(scope), method: 'pix', principalCents: 10_000,
      fineCents: 0, interestCents: 0, discountCents: 0, source: 'manual', idempotencyKey: `baixa-fixo10e-${title.installments[0]!.id}`,
    }));
    return title.document.id;
  }

  async function cursorAndLastSettlement(scope: Scope) {
    const cursor = await admin.query<{ last_seq: string }>(`SELECT last_seq::text AS last_seq FROM accounting_event_cursors
      WHERE tenant_id = $1 AND company_id = $2 AND consumer = 'fiscal-liquidacao'`, [scope.tenantId, scope.companyId]);
    const last = await admin.query<{ seq: string | null }>(`SELECT max(seq)::text AS seq FROM accounting_events WHERE tenant_id = $1 AND company_id = $2
      AND event_type = 'finance.settlement.created'`, [scope.tenantId, scope.companyId]);
    return { cursor: cursor.rows[0]?.last_seq ?? '0', last: last.rows[0]?.seq ?? '0' };
  }

  function consumerFor(backend: ConsumerBackend, seen: string[]) {
    return new SettlementLinkConsumer({ backend, service: { recomputeForFinanceDocument: async (_tx, _scope, id) => { seen.push(id); return 0; } } });
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    const audit = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({
      audit: (event, tx, actor) => audit.recordInTransaction(auditRequest, { ...event, actorId: actor.actorId }, tx),
    }));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO FIX-O10E', 'active')", [tenantId, `tenant-fixo10e-${tenantId}`]);
  }, 60_000);

  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('escrita contínua com transações sobrepostas (sempre uma aberta): o cursor alcança todas as baixas, com atraso, sem inanição', async () => {
    const company = await newCompany('12345678000195');
    const reads: AccountingEventWatermark[] = [];
    const seen: string[] = [];
    // UM backend para todas as rodadas: é o que o worker no ar faz (um DatabaseService por processo → o mesmo backend e estado).
    const consumer = consumerFor(recordingBackend(postgresSettlementConsumerBackend(database), reads), seen);
    const load = continuousWriteLoad(appUrl!);
    const expected: string[] = [];
    const rounds: Array<{ round: number; events: number; caughtUp: boolean }> = [];
    try {
      await load.ready;
      // Três levas de baixas, gravadas COM a carga rodando; depois de cada leva, rodadas até o cursor alcançar a última baixa.
      for (let batch = 0; batch < 3; batch += 1) {
        for (let index = 0; index < 3; index += 1) expected.push(await settledTitle(company));
        let caughtUp = false;
        for (let attempt = 0; attempt < MAX_ROUNDS && !caughtUp; attempt += 1) {
          await delay(ROUND_GAP_MS);
          const report = await consumer.run(company);
          const { cursor, last } = await cursorAndLastSettlement(company);
          caughtUp = cursor === last;
          rounds.push({ round: rounds.length + 1, events: report.events, caughtUp });
        }
        // Sem inanição: a leva toda foi conferida em no máximo MAX_ROUNDS rodadas (o esperado é 2: a 1ª lê a marca, a 2ª anda até ela).
        expect({ batch, caughtUp }).toEqual({ batch, caughtUp: true });
      }
    } finally {
      await load.stop();
    }
    console.info(`FIX-O10E carga contínua: rodadas=${JSON.stringify(rounds)} leiturasDoRetrato=${reads.length}`
      + ` comTransacaoAberta=${reads.filter((read) => BigInt(read.xmin) < BigInt(read.barrier)).length}`);
    // A condição do FIX-O10D vale em TODA leitura do retrato desta prova: sempre havia transação de escrita aberta no servidor.
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.filter((read) => BigInt(read.xmin) >= BigInt(read.barrier))).toEqual([]);
    // Todas as baixas conferidas, cada uma uma vez, na ordem do log.
    expect(seen).toEqual(expected);
    // E a primeira rodada de cada leva não andou (atraso de uma rodada: o limite seguro esperou a marca).
    expect(rounds[0]).toMatchObject({ events: 0, caughtUp: false });
  }, 120_000);

  it('o que segura o cursor é UMA transação que não termina: enquanto ela vive o cursor não passa; terminou, anda na rodada seguinte', async () => {
    const company = await newCompany('11222333000181');
    const seen: string[] = [];
    const consumer = consumerFor(postgresSettlementConsumerBackend(database), seen);
    const expected = [await settledTitle(company), await settledTitle(company)];
    const long = new Client({ connectionString: appUrl });
    await long.connect();
    const load = continuousWriteLoad(appUrl!);
    try {
      await long.query('BEGIN');
      await long.query('SELECT pg_catalog.pg_current_xact_id()');
      await load.ready;
      const during: number[] = [];
      for (let round = 0; round < 4; round += 1) {
        await delay(ROUND_GAP_MS);
        during.push((await consumer.run(company)).events);
      }
      // A garantia do FIX-O17: com uma transação aberta desde antes da 1ª marca, nenhum evento é passado (nem os já visíveis).
      expect(during).toEqual([0, 0, 0, 0]);
      expect(seen).toEqual([]);
      await long.query('COMMIT');
      // A carga contínua continua; a transação longa acabou: a marca guardada passa a valer (o esperado é a 1ª rodada seguinte).
      const after: number[] = [];
      while (seen.length < expected.length && after.length < MAX_ROUNDS) {
        await delay(ROUND_GAP_MS);
        after.push((await consumer.run(company)).events);
      }
      console.info(`FIX-O10E transação longa: rodadas durante=${JSON.stringify(during)} depois=${JSON.stringify(after)}`);
      expect(after.reduce((total, events) => total + events, 0)).toBe(2);
      expect(seen).toEqual(expected);
    } finally {
      await long.query('ROLLBACK').catch(() => undefined);
      await long.end();
      await load.stop();
    }
  }, 60_000);

  it('estado novo a cada rodada (o `--once` do e2e: a marca morre com o processo) nunca anda sob escrita contínua', async () => {
    const company = await newCompany('33444555000181');
    const seen: string[] = [];
    await settledTitle(company);
    const load = continuousWriteLoad(appUrl!);
    const events: number[] = [];
    try {
      await load.ready;
      for (let round = 0; round < 4; round += 1) {
        await delay(ROUND_GAP_MS);
        // Um objeto de backend novo = um estado de limite seguro novo (é o que acontece num processo novo a cada rodada).
        events.push((await consumerFor({ ...postgresSettlementConsumerBackend(database) }, seen).run(company)).events);
      }
    } finally {
      await load.stop();
    }
    expect(events).toEqual([0, 0, 0, 0]);
    expect(seen).toEqual([]);
  }, 60_000);
});
