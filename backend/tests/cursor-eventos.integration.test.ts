import { randomUUID } from 'node:crypto';

import { Client, Pool } from 'pg';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FiscalAutoIssueConsumer } from '../api/src/fiscal/origins/auto-issue.consumer.js';
import { postgresAutoIssueBackend } from '../api/src/fiscal/origins/auto-issue.repository.js';
import { StandingApprovalService } from '../api/src/fiscal/origins/standing-approval.service.js';
import { SettlementLinkConsumer, postgresSettlementConsumerBackend } from '../api/src/fiscal/settlement/index.js';
import { validEnv } from './helpers/env.js';
import { runRoundsUntil } from './helpers/event-rounds.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AutoIssuePort } from '../api/src/fiscal/origins/auto-issue.consumer.js';
import type { FiscalDocumentV2 } from '../api/src/fiscal/issuance/index.js';

/*
 * Garantia do cursor do log `accounting_events` no Postgres real, com conexões independentes: todo evento confirmado é lido uma vez,
 * em qualquer ordem de gravação e confirmação. Vale para os dois consumidores: a emissão automática (`fiscal`) e a conferência da
 * liquidação (`fiscal-liquidacao`). Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

type Scope = { tenantId: string; companyId: string; establishmentId: string };
type Kind = 'fiscal' | 'fiscal-liquidacao';
const KINDS: Kind[] = ['fiscal', 'fiscal-liquidacao'];
type Queryable = Pick<Client, 'query'>;
const delay = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

const scopeQuery = (client: Queryable, scope: Scope) =>
  client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);

/**
 * Grava uma baixa SINTETICA no log. Com `gate`, o comando espera a trava consultiva DEPOIS de receber o `seq` (a linha é montada na
 * ordem das colunas: `seq` é a primeira, `total_cents` vem depois) e antes de gravar a linha.
 */
async function insertEvent(client: Queryable, scope: Scope, documentId: string, gate?: number): Promise<string> {
  const id = randomUUID();
  const { rows: [event] } = await client.query<{ payload: string; sha: string }>(`
    SELECT p.payload::text AS payload, pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.payload::text, 'UTF8')), 'hex') AS sha
      FROM (SELECT pg_catalog.jsonb_build_object('schemaVersion', 1, 'id', $1::text, 'type', 'finance.settlement.created', 'typeVersion', 1,
        'tenantId', $2::text, 'companyId', $3::text, 'establishmentId', NULL, 'occurredOn', '2026-12-11', 'competence', '2026-12', 'timezone', 'America/Sao_Paulo',
        'source', pg_catalog.jsonb_build_object('domain', 'finance', 'entity', 'fin_settlements', 'entityId', $1::text, 'eventId', $1::text),
        'direction', 'receber', 'currency', 'BRL', 'totalCents', 0, 'lines', '[]'::jsonb, 'refs', pg_catalog.jsonb_build_object('documentId', $4::text),
        'reversalOf', NULL, 'ruleVersion', pg_catalog.jsonb_build_object('money', 'half-away-v1'),
        'correlation', pg_catalog.jsonb_build_object('correlationId', NULL, 'causationId', NULL),
        'audit', pg_catalog.jsonb_build_object('actorId', 'teste:cursor', 'actorKind', 'system')) AS payload) AS p`, [id, scope.tenantId, scope.companyId, documentId]);
  const total = gate === undefined ? '0' : '(SELECT 0 FROM pg_catalog.pg_advisory_xact_lock_shared($6::bigint))';
  const values = [id, scope.tenantId, scope.companyId, event!.payload, event!.sha];
  const result = await client.query<{ seq: string }>(`
    INSERT INTO public.accounting_events (id, tenant_id, company_id, event_type, type_version, schema_version, occurred_on, competence, timezone, source_domain,
      source_entity, source_entity_id, source_event_id, direction, currency, total_cents, payload, payload_sha256, actor_id, actor_kind, created_by)
    VALUES ($1::uuid, $2, $3, 'finance.settlement.created', 1, 1, '2026-12-11', '2026-12', 'America/Sao_Paulo', 'finance', 'fin_settlements', $1::text, $1::text,
      'receber', 'BRL', ${total}, $4::jsonb, $5, 'teste:cursor', 'system', 'teste:cursor')
    RETURNING seq::text AS seq`, gate === undefined ? values : [...values, gate]);
  return result.rows[0]!.seq;
}

/** O estorno SINTETICO da baixa gravada em `seq`. */
async function insertReversal(client: Queryable, scope: Scope, seq: string, documentId: string): Promise<void> {
  const id = randomUUID();
  await client.query(`
    WITH p AS MATERIALIZED (SELECT o.id AS original, pg_catalog.jsonb_set(pg_catalog.jsonb_set(pg_catalog.jsonb_set(pg_catalog.jsonb_set(pg_catalog.jsonb_set(o.payload,
        '{id}', pg_catalog.to_jsonb($1::text)), '{type}', '"finance.settlement.reversed"'), '{reversalOf}', pg_catalog.to_jsonb(o.id::text)),
        '{source,eventId}', pg_catalog.to_jsonb($1::text)), '{refs,documentId}', pg_catalog.to_jsonb($5::text)) AS novo, o.*
      FROM public.accounting_events AS o WHERE o.tenant_id = $2 AND o.company_id = $3 AND o.seq = $4::bigint)
    INSERT INTO public.accounting_events (id, tenant_id, company_id, event_type, type_version, schema_version, occurred_on, competence, timezone, source_domain,
      source_entity, source_entity_id, source_event_id, direction, currency, total_cents, reversal_of, payload, payload_sha256, actor_id, actor_kind, created_by)
    SELECT $1::uuid, $2, $3, 'finance.settlement.reversed', 1, 1, p.occurred_on, p.competence, p.timezone, p.source_domain, p.source_entity, p.source_entity_id, $1::text,
      p.direction, 'BRL', 0, p.original, p.novo, pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.novo::text, 'UTF8')), 'hex'), p.actor_id, p.actor_kind, p.created_by FROM p`,
  [id, scope.tenantId, scope.companyId, seq, documentId]);
}

describeWithDatabase('cursor do log contábil: todo evento confirmado é lido uma vez', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const tenantId = randomUUID();
  let database: DatabaseService;
  const clients: Client[] = [];

  async function company(): Promise<Scope> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO cursor', 'active')", [companyId, tenantId, `cursor-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO cursor', '12345678000195', 'America/Sao_Paulo', 'teste:cursor') RETURNING id::text AS id`, [tenantId, companyId]);
    const scope = { tenantId, companyId, establishmentId: establishment.rows[0]!.id };
    const approvals = approvalsOf(scope);
    const preview = await approvals.preview(scope, scope.establishmentId, { trigger: 'ao_receber', models: ['nfe'] });
    await approvals.enable({ scope, actorId: 'dono-1', audit: async () => undefined }, scope.establishmentId,
      { trigger: 'ao_receber', models: ['nfe'], previewHash: preview.previewHash, confirm: true, idempotencyKey: `chave-cursor-${randomUUID()}` });
    return scope;
  }

  const approvalsOf = (scope: Scope) => new StandingApprovalService({ backend: postgresAutoIssueBackend(database),
    establishments: async (_asked, id) => (id === scope.establishmentId ? { id, name: 'Matriz SINTETICO cursor', cnpj: '12345678000195', active: true, headOffice: true } : null) });

  /** Títulos de venda SINTETICOS (só o que os consumidores leem; gatilhos do financeiro fora, só nesta preparação). A venda tem o mesmo id do título. */
  async function titles(scope: Scope, count: number): Promise<string[]> {
    const ids = Array.from({ length: count }, () => randomUUID());
    await admin.query('BEGIN');
    try {
      await admin.query('ALTER TABLE public.fin_documents DISABLE TRIGGER USER');
      await admin.query(`INSERT INTO public.fin_documents (id, tenant_id, company_id, direction, description, competence_date, origin, origin_ref, total_cents, installments_count, owner_id, created_by)
        SELECT id::uuid, $2, $3, 'receber', 'Venda SINTETICO cursor', '2026-12-11', 'venda', id, 1000, 1, 'teste:cursor', 'teste:cursor' FROM pg_catalog.unnest($1::text[]) AS id`, [ids, scope.tenantId, scope.companyId]);
      await admin.query('ALTER TABLE public.fin_documents ENABLE TRIGGER USER');
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    return ids;
  }

  async function connect(): Promise<Client> {
    const client = new Client({ connectionString: appUrl });
    await client.connect();
    clients.push(client);
    return client;
  }

  async function begin(client: Client, scope: Scope) {
    await client.query('BEGIN');
    await scopeQuery(client, scope);
  }

  /** O consumidor real sobre o backend real; `seen` = os títulos na ordem em que foram lidos. */
  function consumerOf(kind: Kind, hooks: { beforeTransaction?: () => Promise<void> } = {}) {
    const seen: string[] = [];
    const source = hooks.beforeTransaction ? hooked(hooks.beforeTransaction) : database;
    if (kind === 'fiscal-liquidacao') {
      const consumer = new SettlementLinkConsumer({ backend: { ...postgresSettlementConsumerBackend(source) },
        service: { recomputeForFinanceDocument: async (_tx, _scope, id) => { seen.push(id); return 1; } } });
      return { seen, run: (scope: Scope): Promise<unknown> => consumer.run(scope) };
    }
    const issued = [{ type: 'nfe', status: 'autorizada' }] as unknown as FiscalDocumentV2[];
    return {
      seen,
      run: (scope: Scope): Promise<unknown> => {
        const port: AutoIssuePort = {
          headOffice: async () => ({ id: scope.establishmentId }),
          resolveOrigin: async (_scope, finance) => ({ origin: { kind: 'venda', id: finance.originRef! }, salesDocumentId: finance.originRef! }),
          groups: async () => [{ group: 'produto', types: ['nfe'] }],
          findByKey: async () => null,
          // Só a leitura do evento pergunta pelas notas vivas: é aqui que ela é contada.
          liveDocuments: async (_scope, origin) => { seen.push(origin.id); return issued; },
          documents: async () => issued,
          preview: async () => { throw new Error('não era para calcular'); },
          issue: async () => { throw new Error('não era para emitir'); },
        };
        return new FiscalAutoIssueConsumer({ backend: postgresAutoIssueBackend(source), approvals: approvalsOf(scope), port,
          clock: { now: () => new Date(Date.now() + 5_000) }, graceMs: 0 })
          .run(scope, { audit: async () => undefined, issueAudit: async () => undefined });
      },
    };
  }

  /** O mesmo banco com um passo do teste antes de cada transação do consumidor (intercala outras conexões entre elas). */
  function hooked(before: () => Promise<void>): DatabaseService {
    return new Proxy(database, {
      get(target, property) {
        if (property === 'withTenantScope') {
          return async (scope: Scope, work: never) => { await before(); return target.withTenantScope(scope, work); };
        }
        const value = Reflect.get(target, property) as unknown;
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '30000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO cursor', 'active')", [tenantId, `cursor-${tenantId}`]);
  }, 60_000);

  afterAll(async () => {
    await Promise.allSettled(clients.map((client) => client.end()));
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  // Nenhuma transação de um teste fica aberta para o seguinte.
  afterEach(async () => { await Promise.allSettled(clients.splice(0).map((client) => client.end())); });

  it.each(KINDS)('%s: a transação que começou a escrever por último e segue aberta segura o cursor: o evento dela é lido quando confirma', async (kind) => {
    const scope = await company();
    const [first, second] = [await connect(), await connect()];
    const reader = consumerOf(kind);
    const { seen } = reader;
    const expected: string[] = [];
    await reader.run(scope); // o cursor da empresa já existe, como no worker no ar
    // Várias vezes: o retrato é do servidor inteiro e a escrita de outro banco no mesmo instante muda o que ele mostra.
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const [early, late] = (await titles(scope, 2)) as [string, string];
      // `second` começa a escrever antes; `first` escreve depois, grava o seq menor e fica aberta; `second` grava o seq maior e confirma.
      await begin(second, scope);
      await second.query('SELECT pg_catalog.pg_current_xact_id()');
      await begin(first, scope);
      await first.query('SELECT pg_catalog.pg_current_xact_id()');
      const low = await insertEvent(first, scope, early);
      const high = await insertEvent(second, scope, late);
      expect(BigInt(low)).toBeLessThan(BigInt(high));
      await second.query('COMMIT');

      await reader.run(scope);
      expect(seen).toEqual(expected);
      await first.query('COMMIT');
      expected.push(early, late);
      await runRoundsUntil(() => reader.run(scope), () => seen.length >= expected.length);
      expect(seen).toEqual(expected);
    }
  }, 90_000);

  it.each(KINDS)('%s: escrita que nasce e confirma entre as leituras do limite não leva o cursor além do que já estava provado', async (kind) => {
    const scope = await company();
    const [open, quick] = [await connect(), await connect()];
    const pool = await titles(scope, 20);
    const base = pool.pop()!;
    await begin(quick, scope);
    await insertEvent(quick, scope, base);
    await quick.query('COMMIT');

    // Antes de CADA transação do consumidor: `quick` começa a escrever, `open` (uma vez) grava o seq menor e fica aberta, `quick`
    // grava o seq maior e confirma.
    const opened: string[] = [];
    const quicks: string[] = [];
    let step = 0;
    let armed = true;
    const { run, seen } = consumerOf(kind, {
      beforeTransaction: async () => {
        step += 1;
        if (!armed || step < 2 || pool.length < 2) return;
        await begin(quick, scope);
        await quick.query('SELECT pg_catalog.pg_current_xact_id()');
        if (opened.length === 0) {
          await begin(open, scope);
          opened.push(pool.pop()!);
          await insertEvent(open, scope, opened[0]!);
        }
        quicks.push(pool.pop()!);
        await insertEvent(quick, scope, quicks.at(-1)!);
        await quick.query('COMMIT');
      },
    });
    await run(scope);
    armed = false;
    // Nada gravado depois do evento aberto pode ter sido lido.
    expect(seen.filter((id) => quicks.includes(id))).toEqual([]);
    await open.query('COMMIT');
    const expected = [base, opened[0]!, ...quicks];
    await runRoundsUntil(() => run(scope), () => seen.length >= expected.length);
    expect([...seen].sort()).toEqual([...expected].sort());
  }, 60_000);

  it.each(KINDS)('%s: quem grava um evento como primeira escrita já tem número de transação quando recebe o seq: o cursor espera por ela', async (kind) => {
    const scope = await company();
    const [writer, other, holder] = [await connect(), await connect(), await connect()];
    const pid = (await writer.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]!.pid;
    const gate = 771_000_000 + Math.floor(Math.random() * 1_000_000);
    const { run, seen } = consumerOf(kind);
    const expected: string[] = [];
    await run(scope);
    // Várias vezes seguidas: a sequência só grava no diário a cada 32 valores, e o resultado não pode depender disso.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const [early, late] = (await titles(scope, 2)) as [string, string];
      await holder.query('SELECT pg_catalog.pg_advisory_lock($1::bigint)', [gate]);
      await begin(writer, scope);
      const writing = insertEvent(writer, scope, early, gate);
      // Espera o comando parar na trava, com o seq já recebido.
      let state: { waiting: boolean; numbered: boolean } | undefined;
      for (let poll = 0; poll < 200 && !state?.waiting; poll += 1) {
        await delay(20);
        state = (await other.query<{ waiting: boolean; numbered: boolean }>(
          `SELECT COALESCE(pg_catalog.bool_or(locktype = 'advisory' AND NOT granted), false) AS waiting,
              COALESCE(pg_catalog.bool_or(locktype = 'transactionid' AND mode = 'ExclusiveLock' AND granted), false) AS numbered
             FROM pg_catalog.pg_locks WHERE pid = $1`, [pid])).rows[0];
      }
      await begin(other, scope);
      const high = await insertEvent(other, scope, late);
      await other.query('COMMIT');
      const before = seen.length;
      await run(scope);
      const passed = seen.slice(before);
      await holder.query('SELECT pg_catalog.pg_advisory_unlock($1::bigint)', [gate]);
      const low = await writing;
      await writer.query('COMMIT');
      expect(BigInt(low)).toBeLessThan(BigInt(high));
      expect(passed).toEqual([]);
      expect(state).toEqual({ waiting: true, numbered: true });
      expected.push(early, late);
      await runRoundsUntil(() => run(scope), () => seen.length >= expected.length);
      expect(seen).toEqual(expected);
    }
  }, 90_000);

  it.each(KINDS)('%s: corrida — muitas conexões gravando e confirmando fora de ordem, com o consumidor rodando — cada evento confirmado é lido uma vez', async (kind) => {
    const scopes = [await company(), await company()];
    const pool = new Pool({ connectionString: appUrl, max: 24 });
    const confirmed = new Map<string, string[]>(scopes.map((scope) => [scope.companyId, []]));
    const available = new Map<string, string[]>();
    for (const scope of scopes) available.set(scope.companyId, await titles(scope, (24 * 15 + 2 * 200) * 3));
    const { run, seen } = consumerOf(kind);
    const random = (max: number) => Math.floor(Math.random() * max);
    let writing = true;
    const writers = (count: number, turns: number, pauseMs: number, among: Scope[]) => Array.from({ length: count }, async (_unused, index) => {
      for (let turn = 0; turn < turns; turn += 1) {
        const scope = among[(index + turn) % among.length]!;
        await delay(random(pauseMs));
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await scopeQuery(client, scope);
          // Metade das transações começa a escrever antes do evento; a outra metade tem o evento como primeira escrita.
          if (random(2) === 0) await client.query('SELECT pg_catalog.pg_current_xact_id()');
          await delay(random(8));
          const documents = available.get(scope.companyId)!.splice(0, 1 + random(3));
          for (const id of documents) { await insertEvent(client, scope, id); await delay(random(6)); }
          await delay(random(25));
          if (random(10) === 0) await client.query('ROLLBACK');
          else {
            await client.query('COMMIT');
            confirmed.get(scope.companyId)!.push(...documents);
          }
        } finally {
          client.release();
        }
      }
    });
    const rounds = (async () => { let total = 0; while (writing) { for (const scope of scopes) await run(scope); total += 1; } return total; })();
    // Muitas escritas abertas ao mesmo tempo; depois, duas conexões se revezando na mesma empresa (a última a começar fica muitas vezes sozinha).
    await Promise.all(writers(24, 15, 60, scopes));
    await Promise.all(writers(2, 200, 60, [scopes[0]!]));
    writing = false;
    const during = await rounds;
    const readDuring = seen.length;
    const expected = [...confirmed.values()].flat();
    await runRoundsUntil(async () => { for (const scope of scopes) await run(scope); }, () => seen.length >= expected.length).catch(() => undefined);
    await pool.end();
    console.info(`corrida ${kind}: eventos=${expected.length} lidosDuranteAEscrita=${readDuring} rodadas=${during} lidos=${seen.length} unicos=${new Set(seen).size}`);
    expect(expected.length).toBeGreaterThan(400);
    expect(new Set(seen).size).toBe(seen.length);
    expect([...seen].sort()).toEqual([...expected].sort());
  }, 120_000);

  /** `seen` = títulos lidos (toda operação tem nota viva, menos as de `withoutNote`). Com a folga REAL de 2 min (sem `graceMs`) e o relógio na mão do teste. */
  function graceConsumer(scope: Scope) {
    const seen: string[] = [];
    const withoutNote = new Set<string>();
    const live = [{ id: randomUUID(), type: 'nfe', status: 'autorizada' }] as unknown as FiscalDocumentV2[];
    const clock = { at: Date.now() };
    const port: AutoIssuePort = {
      headOffice: async () => ({ id: scope.establishmentId }),
      resolveOrigin: async (_scope, finance) => ({ origin: { kind: 'venda', id: finance.originRef! }, salesDocumentId: finance.originRef! }),
      groups: async () => [{ group: 'produto', types: ['nfe'] }],
      findByKey: async () => null,
      liveDocuments: async (_scope, origin) => { seen.push(origin.id); return withoutNote.has(origin.id) ? [] : live; },
      documents: async () => live,
      preview: async () => { throw new Error('não era para calcular'); },
      issue: async () => { throw new Error('não era para emitir'); },
    };
    const consumer = new FiscalAutoIssueConsumer({ backend: postgresAutoIssueBackend(database), approvals: approvalsOf(scope), port, clock: { now: () => new Date(clock.at) } });
    return { seen, withoutNote, clock, run: () => consumer.run(scope, { audit: async () => undefined, issueAudit: async () => undefined }) };
  }

  /** Duas transações que se cruzam: `longer` começa antes e grava o seq MAIOR; `shorter` começa depois e grava o MENOR. Devolve os inícios. */
  async function crossed(scope: Scope, shorter: (client: Client) => Promise<unknown>, longer: (client: Client) => Promise<unknown>) {
    const [long, short] = [await connect(), await connect()];
    const startOf = async (client: Client) => Date.parse((await client.query<{ at: string }>(
      `SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`)).rows[0]!.at);
    await begin(long, scope);
    const older = await startOf(long);
    await delay(600);
    await begin(short, scope);
    const newer = await startOf(short);
    await shorter(short);
    await short.query('COMMIT');
    await longer(long);
    await long.query('COMMIT');
    return { older, newer };
  }
  const GRACE_MS = 2 * 60_000;

  /** Espera o limite seguro alcançar `seq`: a partir daqui, se o cursor não anda, é por causa da folga (e não de outra transação aberta no servidor). */
  async function provenUpTo(scope: Scope, seq: string) {
    await runRoundsUntil(() => postgresAutoIssueBackend(database).eventWatermark(scope, '0'),
      (mark) => BigInt(mark.xmin) >= BigInt(mark.barrier) && BigInt(mark.maxSeq) >= BigInt(seq));
  }

  it('fiscal: rodada em que só o seq maior saiu da folga não passa do menor: os dois são lidos depois, em ordem', async () => {
    const scope = await company();
    const [low, high] = (await titles(scope, 2)) as [string, string];
    const { run, seen, clock } = graceConsumer(scope);
    let last = '0';
    const { older, newer } = await crossed(scope, (client) => insertEvent(client, scope, low), async (client) => { last = await insertEvent(client, scope, high); });
    await provenUpTo(scope, last);
    clock.at = older + GRACE_MS + Math.floor((newer - older) / 2);
    for (let round = 0; round < 4; round += 1) await run();
    expect(seen).toEqual([]);
    clock.at = newer + GRACE_MS + 60_000;
    await runRoundsUntil(run, () => seen.length >= 2);
    expect(seen).toEqual([low, high]);
  }, 60_000);

  it('fiscal: o estorno na folga também segura o cursor: é lido depois, antes do evento de seq maior', async () => {
    const scope = await company();
    const [paid, other] = (await titles(scope, 2)) as [string, string];
    const { run, seen, withoutNote, clock } = graceConsumer(scope);
    const writer = await connect();
    await begin(writer, scope);
    const settled = await insertEvent(writer, scope, paid);
    await writer.query('COMMIT');
    clock.at = Date.now() + 10 * 60_000;
    await runRoundsUntil(run, (report) => BigInt(report.cursor) >= BigInt(settled));
    withoutNote.add(paid); // a nota deste teste não existe no banco: o aviso não teria a que se ligar

    let last = '0';
    const { older, newer } = await crossed(scope, (client) => insertReversal(client, scope, settled, paid), async (client) => { last = await insertEvent(client, scope, other); });
    await provenUpTo(scope, last);
    clock.at = older + GRACE_MS + Math.floor((newer - older) / 2);
    for (let round = 0; round < 4; round += 1) await run();
    expect(seen).toEqual([paid]);
    clock.at = newer + GRACE_MS + 60_000;
    await runRoundsUntil(run, (report) => BigInt(report.cursor) >= BigInt(last));
    expect(seen).toEqual([paid, paid, other]);
  }, 60_000);

  it('fiscal: com a emissão desligada, o cursor para antes do evento na folga', async () => {
    const scope = await company();
    await approvalsOf(scope).disable({ scope, actorId: 'dono-1', audit: async () => undefined }, scope.establishmentId);
    const [low, high] = (await titles(scope, 2)) as [string, string];
    const { run, clock } = graceConsumer(scope);
    let last = '0';
    const { older, newer } = await crossed(scope, (client) => insertEvent(client, scope, low), async (client) => { last = await insertEvent(client, scope, high); });
    await provenUpTo(scope, last);
    clock.at = older + GRACE_MS + Math.floor((newer - older) / 2);
    for (let round = 0; round < 4; round += 1) expect((await run()).cursor).toBe('0');
    clock.at = newer + GRACE_MS + 60_000;
    await runRoundsUntil(run, (report) => report.cursor === last);
  }, 60_000);

  it('fiscal: a lista do banco não devolve evento acima do limite seguro', async () => {
    const scope = await company();
    const writer = await connect();
    const [one, two] = (await titles(scope, 2)) as [string, string];
    await begin(writer, scope);
    const first = await insertEvent(writer, scope, one);
    const second = await insertEvent(writer, scope, two);
    await writer.query('COMMIT');
    const backend = postgresAutoIssueBackend(database);
    const listed = async (upToSeq: string) => (await backend.transaction(scope, (tx) => backend.repository.listEvents(tx, scope,
      { afterSeq: '0', upToSeq, limit: 10, recordedBefore: new Date(Date.now() + 60_000) }))).map((event) => event.seq);
    expect(await listed(first)).toEqual([first]);
    expect(await listed(second)).toEqual([first, second]);
  }, 60_000);

  it('fiscal: com a emissão desligada, o cursor não passa de um evento ainda aberto', async () => {
    const scope = await company();
    await approvalsOf(scope).disable({ scope, actorId: 'dono-1', audit: async () => undefined }, scope.establishmentId);
    const [open, quick] = [await connect(), await connect()];
    const [early, late] = (await titles(scope, 2)) as [string, string];
    const { run, clock } = graceConsumer(scope);
    clock.at = Date.now() + 10 * 60_000;
    await begin(open, scope);
    const low = await insertEvent(open, scope, early);
    await begin(quick, scope);
    const high = await insertEvent(quick, scope, late);
    await quick.query('COMMIT');
    for (let round = 0; round < 4; round += 1) expect(BigInt((await run()).cursor) < BigInt(low)).toBe(true);
    await open.query('COMMIT');
    await runRoundsUntil(run, (report) => report.cursor === high);
  }, 60_000);

  it('fiscal: a conferência não passa de um evento ainda aberto, mesmo com o cursor da emissão já depois dele', async () => {
    const scope = await company();
    const [open, quick] = [await connect(), await connect()];
    const [early, late] = (await titles(scope, 2)) as [string, string];
    await begin(open, scope);
    const low = await insertEvent(open, scope, early);
    await begin(quick, scope);
    const high = await insertEvent(quick, scope, late);
    await quick.query('COMMIT');
    await admin.query(`INSERT INTO public.accounting_event_cursors (tenant_id, company_id, consumer, last_seq) VALUES ($1, $2, 'fiscal', $3)`, [scope.tenantId, scope.companyId, high]);
    const reviewed = async () => BigInt((await admin.query<{ seq: string }>(
      "SELECT last_seq::text AS seq FROM public.accounting_event_cursors WHERE company_id = $1 AND consumer = 'fiscal-conferencia'", [scope.companyId])).rows[0]?.seq ?? '0');
    const { run } = consumerOf('fiscal');
    for (let round = 0; round < 4; round += 1) await run(scope);
    expect(await reviewed() < BigInt(low)).toBe(true);
    await open.query('COMMIT');
    await runRoundsUntil(async () => { await run(scope); return reviewed(); }, (seq) => seq >= BigInt(high));
  }, 60_000);

  it('a numeração dos eventos é entregue uma a uma: com reserva por conexão, um seq menor nasceria depois do maior', async () => {
    const { rows } = await admin.query(`SELECT s.seqcache::int AS cache, s.seqincrement::int AS step FROM pg_catalog.pg_sequence AS s
      WHERE s.seqrelid = pg_catalog.pg_get_serial_sequence('public.accounting_events', 'seq')::pg_catalog.regclass`);
    expect(rows).toEqual([{ cache: 1, step: 1 }]);
  });

  it('fiscal: a conferência traz o recebimento sem nota que o cursor já passou, uma vez, só na empresa dele, sem emitir', async () => {
    const [scope, neighbor] = [await company(), await company()];
    const writer = await connect();
    const [without, reversed, issued] = (await titles(scope, 3)) as [string, string, string];
    await begin(writer, scope);
    await insertEvent(writer, scope, without);
    const settled = await insertEvent(writer, scope, reversed);
    await insertReversal(writer, scope, settled, reversed);
    const last = await insertEvent(writer, scope, issued);
    await writer.query('COMMIT');
    await admin.query(`INSERT INTO public.accounting_event_cursors (tenant_id, company_id, consumer, last_seq) VALUES ($1, $2, 'fiscal', $3)`, [scope.tenantId, scope.companyId, last]);

    const port = {
      headOffice: async (asked: { companyId: string }) => ({ id: asked.companyId === scope.companyId ? scope.establishmentId : neighbor.establishmentId }),
      resolveOrigin: async (_scope: unknown, finance: { originRef: string | null }) => ({ origin: { kind: 'venda', id: finance.originRef! }, salesDocumentId: finance.originRef! }),
      groups: async () => [{ group: 'produto', types: ['nfe', 'nfce'] }],
      findByKey: async () => null, liveDocuments: async () => [],
      documents: async (_scope: unknown, origin: { id: string }) => (origin.id === issued ? [{ type: 'nfe', status: 'cancelada' }] : []),
      preview: async () => { throw new Error('não era para calcular'); },
      issue: async () => { throw new Error('não era para emitir'); },
    } as unknown as AutoIssuePort;
    const backend = postgresAutoIssueBackend(database);
    const run = (target: Scope) => new FiscalAutoIssueConsumer({ backend, approvals: approvalsOf(target), port, clock: { now: () => new Date(Date.now() + 5_000) }, graceMs: 0 })
      .run(target, { audit: async () => undefined, issueAudit: async () => undefined });
    const pendings = async () => (await admin.query<{ company_id: string; origin_id: string; status: string; reason_code: string }>(
      'SELECT company_id::text, origin_id, status, reason_code FROM public.fiscal_auto_issue_pendings WHERE tenant_id = $1 AND company_id = ANY ($2)',
      [scope.tenantId, [scope.companyId, neighbor.companyId]])).rows;
    await runRoundsUntil(async () => { await run(scope); return pendings(); }, (rows) => rows.length > 0);
    await run(neighbor);
    expect(await pendings()).toEqual([{ company_id: scope.companyId, origin_id: without, status: 'aberta', reason_code: 'AUTO_ISSUE_REVIEW_NO_DOCUMENT' }]);

    // Outras rodadas: nada duplica.
    await run(scope);
    await run(scope);
    expect(await pendings()).toHaveLength(1);
  }, 60_000);
});
