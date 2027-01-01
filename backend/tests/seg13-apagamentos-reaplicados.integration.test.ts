import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { appendErasureLog, erasureDigest, erasureHeadPath, readErasureLog } from '../api/src/privacy/retention/erasure-log.js';
import { ADD_PHRASE, ERASURE_REPLAY_ACTOR, storedErasures } from '../api/src/privacy/retention/erasure-replay.js';
import { PrivacyEraseJobs, PrivacySubjectsService, drizzlePrivacySubjectsStore, partyConversationsEraser } from '../api/src/privacy/subject-requests/index.js';
import { eraseConversations } from '../api/src/privacy/subject-requests/party-conversations.eraser.js';
import { withCopies } from '../api/src/privacy/subject-requests/party-conversations.finder.js';
import { databaseRecovery } from '../api/src/privacy/retention/recovery-state.js';
import { FIRST_TIME_PHRASE, runPrivacyErasuresCommand } from '../scripts/privacy-erasures.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteLegalHolds } from './helpers/legal-hold-cleanup.js';

import type { ReplayTools } from '../api/src/privacy/retention/erasure-replay.js';

/*
 * SEG-13 no Postgres real: o que foi apagado depois de uma cópia de segurança não volta com ela. O registro dos apagamentos fica fora do
 * banco, só com identificadores; depois de restaurar, o comando refaz cada apagamento pelo caminho original, confere um por um e só então libera.
 * Aqui "restaurar a cópia" é pôr de volta, numa transação, as linhas da empresa como estavam (inclusive o registro interno, que também volta
 * no tempo). Dados SINTETICOS.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const tenantId = randomUUID();
const A = { tenantId, companyId: randomUUID() };
const TRACES = /marina|98877-?6655|988776655|segredo|tarefa excluida|rg-da-pessoa/iu;
/** De quem depende para quem é dependido: a ordem de apagar; ao contrário, a de gravar. */
const TABLES = ['public.privacy_erase_suspensions', 'public.privacy_erase_doubts', 'public.privacy_erase_jobs', 'public.privacy_retention_records', 'public.privacy_subject_requests', 'public.inbox_channel_outbox', 'public.inbox_messages',
  'public.inbox_conversations', 'public.inbox_contacts', 'public.inbox_queues', 'public.sofia_conversation_log', 'public.workspace_activity_events', 'public.workspace_records', 'public.sofia_media_files', 'public.tenant_assets',
  'public.party_contacts', 'public.parties', 'dz23_private.privacy_erasures'];

describeWithDatabase('SEG-13: apagamentos refeitos depois de restaurar uma cópia', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  const env = validEnv({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_MIGRATION_URL: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '4', DATABASE_STATEMENT_TIMEOUT: '10000' });
  let database: DatabaseService;
  let folder: string;
  let log: string;
  let removed: string[];
  /** Arquivo que o armazenamento não apaga. */
  let stuckFile: string | undefined;
  let ids: Record<'marina' | 'rosa' | 'conversation' | 'rosaConversation' | 'thread' | 'task' | 'kept' | 'chatFile' | 'looseFile', string>;

  const actAs = () => admin.query("SELECT set_config('dz23.tenant_id', $1, false), set_config('dz23.company_id', $2, false)", [A.tenantId, A.companyId]);

  /** Os serviços de verdade, com o armazenamento trocado por um que só anota. */
  const tools = (own: DatabaseService): ReplayTools => {
    const markDeleted = async (id: string, forgetName: boolean) => {
      if (id === stuckFile) throw new Error('armazenamento fora do ar');
      removed.push(id);
      await admin.query(`UPDATE public.tenant_assets SET status = 'deleted', deleted_at = COALESCE(deleted_at, now())${forgetName ? ", filename = 'arquivo-apagado', object_key = 'apagado/' || id::text" : ''} WHERE id = $1`, [id]);
    };
    const jobs = () => new PrivacyEraseJobs(own, { memoryEnabled: () => false, forgetMemory: async () => false, removeFile: async ({ assetId }) => markDeleted(assetId, true) });
    return {
      jobs, audit: async () => undefined,
      removeAsset: async (_scope, id, forgetName) => markDeleted(id, forgetName),
      removeDocument: async () => undefined,
      subjects: (pending) => new PrivacySubjectsService<unknown>(drizzlePrivacySubjectsStore(own) as never, undefined, [], [partyConversationsEraser(pending)], pending),
    };
  };
  /** O comando como quem opera o roda: o código de saída e a resposta. */
  /** A última exportação antes da parada, com o sistema fechado. */
  const close = () => run('exportar', '--encerrar');
  const run = async (...argv: string[]): Promise<{ code: number; answer: Record<string, unknown> }> => {
    const lines: string[] = [];
    const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error')].map((spy) => spy.mockImplementation((line: unknown) => { lines.push(String(line)); }));
    try {
      const code = await runPrivacyErasuresCommand(env, [argv[0]!, '--arquivo', log, ...argv.slice(1)], tools);
      const answer = JSON.parse(lines.at(-1)!) as Record<string, unknown>;
      if (argv[0] === 'exportar' && code === 0) stopped = String(answer.em);
      return { code, answer };
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  };

  async function snapshot(): Promise<Map<string, unknown[]>> {
    await actAs();
    const copy = new Map<string, unknown[]>();
    for (const table of TABLES) copy.set(table, (await admin.query(`SELECT to_jsonb(t) AS row FROM ${table} AS t WHERE tenant_id::text = $1`, [tenantId])).rows.map((row) => row.row));
    return copy;
  }
  async function restore(copy: ReadonlyMap<string, unknown[]>): Promise<void> {
    await admin.query('BEGIN');
    try {
      await actAs();
      for (const table of TABLES) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      for (const table of TABLES) await admin.query(`DELETE FROM ${table} WHERE tenant_id::text = $1`, [tenantId]);
      for (const table of [...TABLES].reverse()) {
        const { rows } = await admin.query("SELECT pg_catalog.string_agg(pg_catalog.quote_ident(attname), ', ' ORDER BY attnum) AS list FROM pg_catalog.pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped AND attgenerated = ''", [table]);
        await admin.query(`INSERT INTO ${table} (${rows[0].list}) OVERRIDING SYSTEM VALUE SELECT ${rows[0].list} FROM pg_catalog.jsonb_populate_recordset(NULL::${table}, $1::jsonb)`, [JSON.stringify(copy.get(table) ?? [])]);
      }
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
      for (const table of TABLES) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      // Uma cópia restaurada nasce em outro lugar; a marca dela é a do banco de onde veio.
      await admin.query("UPDATE dz23_private.privacy_erasure_origin SET home = repeat('0', 64), recovery = 'liberado', replay_log_hash = NULL");
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  }
  /** O que a empresa guarda, fora a trilha dos próprios pedidos, como texto. */
  const stored = async () => [...await snapshot()].filter(([table]) => !table.includes('privacy_')).flatMap(([table, rows]) => rows
    // O excluído no dia a dia continua marcado no banco até o prazo dele; o que importa aqui é ele não estar mais disponível.
    .filter((row) => (row as { id: string; deleted_at?: string | null }).deleted_at == null || table === 'public.parties').map((row) => `${table} ${JSON.stringify(row)}`));
  /** Quantas linhas ficaram em cada tabela. O histórico de atividade fica de fora: refazer também é uma atividade. */
  const counts = async () => Object.fromEntries((await stored()).map((row) => row.split(' ')[0]!).filter((table) => table !== 'public.workspace_activity_events').sort()
    .map((table, _index, all) => [table, all.filter((other) => other === table).length]));
  const traces = async () => (await stored()).filter((row) => TRACES.test(row) && !row.includes('workspace_activity_events'));

  async function person(name: string, phone: string): Promise<string> {
    const id = randomUUID();
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, phone, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], $4, $5, 'dona', 'dona', 'dona')`, [id, A.tenantId, A.companyId, name, phone]);
    return id;
  }
  async function file(filename: string): Promise<string> {
    const id = randomUUID();
    await admin.query(`INSERT INTO public.tenant_assets (id, tenant_id, company_id, purpose, object_key, filename, mime_type, size_bytes, sha256, status, created_by, created_at, completed_at)
      VALUES ($1, $2, $3, 'attachment', $4, $5, 'application/pdf', 10, $6, 'ready', 'dona', now(), now())`, [id, A.tenantId, A.companyId, `chave/${id}`, filename, 'a'.repeat(64)]);
    return id;
  }
  async function record(resource: string, data: Record<string, unknown>): Promise<string> {
    const id = randomUUID();
    await admin.query("INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, $4, $5::jsonb, 'dona', 'dona')", [id, A.tenantId, A.companyId, resource, JSON.stringify(data)]);
    return id;
  }
  async function conversation(queue: string, phone: string, name: string, body: string, asset?: string): Promise<string> {
    const [contact, talk, own] = [randomUUID(), randomUUID(), [A.tenantId, A.companyId]];
    await admin.query("INSERT INTO public.inbox_contacts (id, tenant_id, company_id, channel, external_id, display_name, phone) VALUES ($1, $2, $3, 'meta_whatsapp', $4, $5, $4)", [contact, ...own, phone, name]);
    await admin.query("INSERT INTO public.inbox_conversations (id, tenant_id, company_id, contact_id, queue_id, channel, provider_conversation_id, customer_name) VALUES ($1, $2, $3, $4, $5, 'meta_whatsapp', $6, $7)", [talk, ...own, contact, queue, phone, name]);
    await admin.query("INSERT INTO public.inbox_messages (tenant_id, company_id, conversation_id, provider_message_id, direction, kind, body, idempotency_key, media_asset_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $4, $8)",
      [...own, talk, `wamid.${talk}`, ...(asset ? ['outbound', 'document'] : ['inbound', 'text']), body, asset ?? null]);
    return talk;
  }

  async function eraseDayToDay(): Promise<void> {
    // Pelo papel da aplicação, como a exclusão do dia a dia.
    await database.withTenantScope(A, async (tx) => {
      const { sql } = await import('drizzle-orm');
      await tx.execute(sql`UPDATE public.workspace_records SET deleted_at = now(), updated_by = 'dona' WHERE id = ${ids.task}::uuid`);
      await tx.execute(sql`UPDATE public.tenant_assets SET status = 'deleted', deleted_at = now() WHERE id = ${ids.looseFile}::uuid`);
    });
  }
  async function eraseMarina(): Promise<void> {
    const kit = tools(database);
    const service = kit.subjects(kit.jobs(A));
    const context = { scope: A, actorId: 'dona', authorizeParty: () => undefined, audit: kit.audit };
    const { request } = await service.open(context, { requesterName: 'Titular', channel: 'email', type: 'anonimizacao', partyId: ids.marina });
    await expect(service.anonymize(context, ids.marina, { requestId: request.id, confirm: true })).resolves.toMatchObject({ request: { status: 'concluido' } });
    await actAs();
  }
  /** O banco em uso, como a instalação o deixa. */
  const inUse = () => admin.query("UPDATE dz23_private.privacy_erasure_origin SET replay_log_hash = NULL, recovery = 'liberado', home = dz23_private.privacy_database_home()");
  const soon = () => new Date(Date.now() + 60_000).toISOString();
  /** A parada informada: a hora da última exportação boa. */
  let stopped: string;

  beforeAll(async () => {
    await admin.connect();
    await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino', 'active')", [tenantId, `seg13-${tenantId}`]);
    await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa', 'active')", [A.companyId, tenantId, `seg13-${A.companyId}`]);
    database = new DatabaseService(ConfigService.fromEnv(env));
  }, 60_000);

  beforeEach(async () => {
    await deleteLegalHolds(admin, [A]);
    await restore(new Map());
    // O registro interno é de todas as empresas; o de outros testes neste banco sairia no mesmo arquivo.
    await admin.query('BEGIN');
    await admin.query('ALTER TABLE dz23_private.privacy_erasures DISABLE TRIGGER USER');
    await admin.query('DELETE FROM dz23_private.privacy_erasures');
    await admin.query('ALTER TABLE dz23_private.privacy_erasures ENABLE TRIGGER USER');
    await inUse();
    await admin.query('COMMIT');
    if (folder) await rm(folder, { recursive: true, force: true });
    folder = await mkdtemp(join(tmpdir(), 'dz23-apagamentos-'));
    log = join(folder, 'apagamentos.jsonl');
    [removed, stuckFile] = [[], undefined];
    await actAs();
    const queue = randomUUID();
    await admin.query("INSERT INTO public.inbox_queues (id, tenant_id, company_id, name) VALUES ($1, $2, $3, 'Fila')", [queue, A.tenantId, A.companyId]);
    const chatFile = await file('contrato-marina.pdf');
    ids = {
      chatFile, looseFile: await file('rg-da-pessoa.pdf'), marina: await person('Marina Alves', '(11) 98877-6655'), rosa: await person('Rosa Lima', '(11) 97766-5544'),
      conversation: await conversation(queue, '5511988776655', 'Marina Alves', 'segredo', chatFile), rosaConversation: await conversation(queue, '5511977665544', 'Rosa Lima', 'recado da Rosa'),
      thread: await record('whatsapp', { recordType: 'inbox_thread', customer: 'Marina Alves', contactWaId: '5511988776655', provider: 'meta_whatsapp', messages: [{ id: 'wamid.sofia', body: 'segredo' }] }),
      task: await record('tasks', { title: 'tarefa excluida' }), kept: await record('tasks', { title: 'tarefa que fica' }),
    };
    await admin.query("INSERT INTO public.sofia_conversation_log (tenant_id, company_id, project, contact_wa_id, direction, message_id) VALUES ($1, $2, 'p', '5511988776655', 'in', $3)", [tenantId, A.companyId, `wamid.${tenantId}`]);
    // O registro começa com o sistema, antes de qualquer apagamento.
    expect(await run('exportar')).toMatchObject({ code: 0, answer: { total: 0 } });
  }, 60_000);

  afterAll(async () => {
    await deleteLegalHolds(admin, [A]);
    await restore(new Map());
    await inUse();
    await admin.query('DELETE FROM public.companies WHERE tenant_id::text = $1', [tenantId]).catch(() => undefined);
    if (folder) await rm(folder, { recursive: true, force: true });
    await database.shutdown();
    await admin.end();
  });

  it('apagar, restaurar a cópia antiga, ver que voltou, refazer e ver que sumiu', async () => {
    const copy = await snapshot();
    expect(await traces()).not.toEqual([]);
    await eraseMarina();
    await eraseDayToDay();
    expect(await traces()).toEqual([]);
    const after = await counts();
    expect(await close()).toMatchObject({ code: 0, answer: { total: expect.any(Number), encerrado: true } });
    const text = await readFile(log, 'utf8');
    expect(text).not.toMatch(TRACES);
    const kinds = text.trim().split('\n').map((line) => (JSON.parse(line) as { kind: string }).kind);
    expect(new Set(kinds)).toEqual(new Set(['registro', 'arquivo', 'arquivo_nome', 'conversa', 'conversa_registro', 'registro_sofia', 'titular']));
    expect(await run('conferir')).toMatchObject({ code: 0, answer: { aindaGuardados: [] } });

    await restore(copy);
    expect(await traces()).not.toEqual([]);
    // A cópia não pode passar por cima do registro, e a conferência mostra o que voltou sem mudar nada.
    expect(await run('exportar')).toMatchObject({ code: 1, answer: { code: 'ERASURE_RECOVERY_OPEN' } });
    const check = await run('conferir');
    expect(check.code).toBe(2);
    expect((check.answer.aindaGuardados as unknown[]).length).toBe(kinds.length);
    expect(await readFile(log, 'utf8')).toBe(text);

    const redone = await run('reaplicar', '--parou-em', stopped);
    expect(redone).toMatchObject({ code: 0, answer: { liberado: true, total: kinds.length, vieramDeVolta: kinds.length, refeitos: kinds.length, pendentes: [], tarefasPorTerminar: 0 } });
    expect(await traces()).toEqual([]);
    expect(await counts()).toEqual(after);
    // Quem não pediu nada fica como estava.
    expect((await admin.query('SELECT body FROM public.inbox_messages WHERE conversation_id = $1', [ids.rosaConversation])).rows).toEqual([{ body: 'recado da Rosa' }]);
    expect((await admin.query('SELECT anonymized_at FROM public.parties WHERE id = $1', [ids.rosa])).rows).toEqual([{ anonymized_at: null }]);
    expect((await admin.query('SELECT deleted_at FROM public.workspace_records WHERE id = $1', [ids.kept])).rows).toEqual([{ deleted_at: null }]);
    expect((await admin.query('SELECT updated_by FROM public.workspace_records WHERE id = $1', [ids.task])).rows).toEqual([{ updated_by: ERASURE_REPLAY_ACTOR }]);
    expect(removed).toEqual(expect.arrayContaining([ids.chatFile, ids.looseFile]));
    // Repetir não muda nada, e o registro volta a andar de onde parou.
    expect(await run('reaplicar', '--parou-em', stopped)).toMatchObject({ code: 0, answer: { vieramDeVolta: 0 } });
    expect(await run('exportar')).toMatchObject({ code: 0, answer: { exportados: 0, total: kinds.length } });
  }, 60_000);

  it('registro vazio, de outro sistema ou com menos apagamentos do que o banco conhece é recusado, e nenhuma linha é gravada', async () => {
    await eraseDayToDay();
    await run('exportar');
    const full = await readErasureLog(log);
    const origin = full.head!.origin!;
    await eraseMarina();
    const internal = async () => (await admin.query('SELECT count(*)::int AS erasures, (SELECT replay_log_hash FROM dz23_private.privacy_erasure_origin) AS replay FROM dz23_private.privacy_erasures')).rows[0];
    const before = await internal();
    const foreign = { kind: 'registro' as const, tenantId: randomUUID(), companyId: randomUUID(), subjectId: randomUUID() };
    const strange = { ...foreign, digest: erasureDigest(foreign), erasedAt: new Date().toISOString() };
    const files = {
      vazio: [[], origin, 'sabe mais que este registro'], outro: [[strange], 'b'.repeat(64), 'outro sistema'],
      semOrigem: [full.entries, undefined, 'não diz de que sistema'], antigo: [full.entries, origin, 'sabe mais que este registro'],
    } as const;
    for (const [name, [entries, from, says]] of Object.entries(files)) {
      log = join(folder, `${name}.jsonl`);
      await appendErasureLog(log, await readErasureLog(log), entries, { at: new Date(), origin: from });
      for (const command of [['reaplicar', '--parou-em', stopped], ['conferir']]) expect([name, await run(...command)]).toEqual([name, { code: 2, answer: expect.objectContaining({ motivo: expect.stringContaining(says) }) }]);
      expect(await internal()).toEqual(before);
    }
    // Com o registro em dia, o mesmo comando libera; duas vezes ao mesmo tempo, também, sem nada pela metade.
    log = join(folder, 'apagamentos.jsonl');
    await close();
    const quiet = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error')].map((spy) => spy.mockImplementation(() => undefined));
    const together = [1, 2].map(() => runPrivacyErasuresCommand(env, ['reaplicar', '--arquivo', log, '--parou-em', stopped], tools));
    await expect(Promise.all(together).finally(() => { for (const spy of quiet) spy.mockRestore(); })).resolves.toEqual([0, 0]);
    expect(await run('conferir')).toMatchObject({ code: 0, answer: { aindaGuardados: [] } });
  }, 60_000);

  it('a conversa apagada sozinha some de novo, e o cadastro da pessoa fica como estava', async () => {
    const copy = await snapshot();
    const erased = async () => (await admin.query('SELECT body FROM public.inbox_messages WHERE conversation_id = $1', [ids.rosaConversation])).rows.map((row) => row.body);
    await database.withTenantScope(A, async (tx) => {
      await eraseConversations(tx, tools(database).jobs(A), { scope: A, targets: await withCopies(tx, A, [ids.rosaConversation]), actorId: 'dona', requestId: null });
    });
    await actAs();
    const after = await erased();
    expect(after).not.toEqual(['recado da Rosa']);
    await close();
    await restore(copy);
    await actAs();
    expect(await erased()).toEqual(['recado da Rosa']);
    expect(await run('reaplicar', '--parou-em', stopped)).toMatchObject({ code: 0, answer: { liberado: true, vieramDeVolta: 1, refeitos: 1, pendentes: [], tarefasPorTerminar: 0 } });
    await actAs();
    expect(await erased()).toEqual(after);
    expect((await admin.query('SELECT name, anonymized_at FROM public.parties WHERE id = $1', [ids.rosa])).rows).toEqual([{ name: 'Rosa Lima', anonymized_at: null }]);
  }, 60_000);

  it('não libera quando um apagamento não dá para refazer; resolvido, repetir o comando libera', async () => {
    const copy = await snapshot();
    await eraseMarina();
    await eraseDayToDay();
    await close();
    await restore(copy);
    // A cópia trouxe um processo aberto da pessoa, e o armazenamento está fora do ar para um arquivo.
    await actAs();
    await admin.query("INSERT INTO public.privacy_legal_holds (tenant_id, company_id, party_id, reason, created_by, updated_by) VALUES ($1, $2, $3, 'processo_judicial', 'dona', 'dona')", [A.tenantId, A.companyId, ids.marina]);
    stuckFile = ids.looseFile;
    const refused = await run('reaplicar', '--parou-em', stopped);
    expect(refused).toMatchObject({ code: 2, answer: { liberado: false } });
    expect(refused.answer.pendentes).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'titular', subjectId: ids.marina, reason: expect.stringContaining('PRIVACY_LEGAL_HOLD') }), expect.objectContaining({ kind: 'arquivo', subjectId: ids.looseFile, reason: 'Error' }),
    ]));
    expect(JSON.stringify(refused.answer)).not.toMatch(TRACES);
    await admin.query("UPDATE public.privacy_legal_holds SET released_at = now(), released_by = 'dona' WHERE party_id = $1", [ids.marina]);
    stuckFile = undefined;
    expect(await run('reaplicar', '--parou-em', stopped)).toMatchObject({ code: 0, answer: { liberado: true, pendentes: [] } });
    expect(await traces()).toEqual([]);
  }, 60_000);

  it('não libera com o registro atrasado, incompleto ou ausente', async () => {
    const copy = await snapshot();
    await eraseDayToDay();
    await close();
    await restore(copy);
    const late = await run('reaplicar', '--parou-em', soon());
    expect(late).toMatchObject({ code: 2, answer: { liberado: false, pendentes: [], janela: expect.stringContaining('--janela-conferida') } });
    expect(await run('reaplicar', '--parou-em', soon(), '--janela-conferida', 'Operadora')).toMatchObject({ code: 0, answer: { liberado: true, janelaConferidaPor: 'Operadora' } });
    const lines = (await readFile(log, 'utf8')).split('\n');
    await writeFile(log, `${lines[0]}\n`);
    expect(await run('reaplicar', '--parou-em', stopped)).toMatchObject({ code: 1, answer: { code: 'ERASURE_LOG_BROKEN' } });
    log = join(folder, 'outro.jsonl');
    expect(await run('reaplicar', '--parou-em', stopped)).toMatchObject({ code: 1, answer: { code: 'ERASURE_LOG_MISSING' } });
  }, 60_000);

  it('relógio de quem exporta três horas adiantado ou atrasado não muda nada; registro com data no futuro é recusado sem gravar', async () => {
    const copy = await snapshot();
    await eraseDayToDay();
    vi.useFakeTimers({ toFake: ['Date'] });
    const real = Date.now();
    try {
      for (const hours of [3, -3]) {
        vi.setSystemTime(real + hours * 3_600_000);
        const { answer } = await run('exportar');
        expect(Math.abs(Date.parse(String(answer.em)) - real), `${hours} h`).toBeLessThan(120_000);
      }
    } finally { vi.useRealTimers(); }
    await close();
    await restore(copy);
    // A mesma cabeça, escrita por quem tivesse o relógio errado.
    const head = JSON.parse(await readFile(erasureHeadPath(log), 'utf8')) as { exportedAt: string };
    const at = (hours: number) => writeFile(erasureHeadPath(log), JSON.stringify({ ...head, exportedAt: new Date(Date.parse(head.exportedAt) + hours * 3_600_000).toISOString() }));
    await at(3);
    for (const command of [['reaplicar', '--parou-em', stopped], ['conferir']]) expect(await run(...command)).toMatchObject({ code: 2, answer: { motivo: expect.stringContaining('mais de 5 minutos no futuro') } });
    expect((await admin.query('SELECT deleted_at FROM public.workspace_records WHERE id = $1', [ids.task])).rows).toEqual([{ deleted_at: null }]);
    await at(-3);
    expect(await run('reaplicar', '--parou-em', stopped)).toMatchObject({ code: 2, answer: { liberado: false, janela: expect.stringContaining('antes da parada') } });
    await at(0);
    expect(await run('reaplicar', '--parou-em', stopped)).toMatchObject({ code: 0, answer: { liberado: true } });
  }, 60_000);

  it('registro começado no banco restaurado não libera: exige a confirmação escrita e, mesmo com ela, não vale para a parada', async () => {
    const copy = await snapshot();
    await eraseDayToDay();
    await close();
    const [real, moment] = [log, stopped];
    await eraseMarina();
    const known = await snapshot();
    // A cópia já conhece os primeiros apagamentos, e o que foi apagado depois dela voltou.
    await restore(new Map([...copy, ['dz23_private.privacy_erasures', known.get('dz23_private.privacy_erasures')!]]));
    log = join(folder, 'comecado-agora.jsonl');
    for (const flags of [[], ['--encerrar'], ['--primeira-vez', FIRST_TIME_PHRASE]]) expect(await run('exportar', ...flags)).toMatchObject({ code: 1, answer: { code: 'ERASURE_RECOVERY_OPEN' } });
    expect(await run('exportar', '--primeira-vez', 'sim')).toMatchObject({ code: 1, answer: { code: 'PRIVACY_ERASURES_FIRST_TIME_NOT_CONFIRMED' } });
    // Começado depois da parada, num banco em uso: não vale para ela, nem com a janela conferida.
    await inUse();
    for (const flags of [[], ['--encerrar']]) expect(await run('exportar', ...flags)).toMatchObject({ code: 1, answer: { code: 'ERASURE_LOG_NEW' } });
    expect(await run('exportar', '--primeira-vez', FIRST_TIME_PHRASE)).toMatchObject({ code: 0 });
    await close();
    for (const flags of [[], ['--janela-conferida', 'Operadora']]) {
      expect(await run('reaplicar', '--parou-em', moment, ...flags)).toMatchObject({ code: 2, answer: { liberado: false, motivo: expect.stringContaining('depois da parada') } });
    }
    log = real;
  }, 60_000);

  it('registro do dia da cópia: o banco restaurado não o continua, a API é avisada, e só o registro da parada libera', async () => {
    const state = async () => (await admin.query('SELECT dz23_private.privacy_recovery_state() AS state')).rows[0].state as string;
    await run('exportar');
    const copy = await snapshot();
    const ofTheDay = join(folder, 'do-dia.jsonl');
    await copyFile(log, ofTheDay);
    await copyFile(erasureHeadPath(log), erasureHeadPath(ofTheDay));
    await eraseMarina();
    await eraseDayToDay();
    await close();
    const [right, stop] = [log, stopped];
    expect([await state(), await databaseRecovery(database)]).toEqual(['liberado', 'liberado']);
    await restore(copy);
    expect([await state(), await databaseRecovery(database)]).toEqual(['restaurado', 'restaurado']);
    log = ofTheDay;
    expect(await run('conferir')).toMatchObject({ code: 2, answer: { estado: 'restaurado', aindaGuardados: [] } });
    expect(await run('reaplicar', '--parou-em', stop)).toMatchObject({ code: 2, answer: { liberado: false, estado: 'conferindo' } });
    for (const flags of [['--encerrar'], [], ['--primeira-vez', FIRST_TIME_PHRASE], ['--retomar', FIRST_TIME_PHRASE]]) {
      expect(await run('exportar', ...flags), flags[0]).toMatchObject({ code: 1, answer: { code: 'ERASURE_RECOVERY_OPEN' } });
      expect(await run('reaplicar', '--parou-em', stop), flags[0]).toMatchObject({ code: 2, answer: { liberado: false } });
    }
    expect([await state(), (await traces()).length > 0]).toEqual(['conferindo', true]);
    log = right;
    expect(await run('reaplicar', '--parou-em', stop)).toMatchObject({ code: 0, answer: { liberado: true, estado: 'liberado' } });
    expect([await state(), await databaseRecovery(database), await traces()]).toEqual(['liberado', 'liberado', []]);
  }, 60_000);

  it('quem opera avisa que o banco voltou de uma imagem do disco: ele espera até ser refeito; o papel da API só lê o estado', async () => {
    await eraseDayToDay();
    await close();
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try { expect(await runPrivacyErasuresCommand(env, ['restaurado'], tools)).toBe(0); } finally { spy.mockRestore(); }
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ estado: 'restaurado' });
    expect(await run('exportar')).toMatchObject({ code: 1, answer: { code: 'ERASURE_RECOVERY_OPEN' } });
    const app = new Client({ connectionString: process.env.TENANT_DATABASE_INTEGRATION_URL });
    await app.connect();
    try {
      expect((await app.query('SELECT dz23_private.privacy_recovery_state() AS state')).rows).toEqual([{ state: 'restaurado' }]);
      for (const query of ['SELECT recovery FROM dz23_private.privacy_erasure_origin', "UPDATE dz23_private.privacy_erasure_origin SET recovery = 'liberado'", 'SELECT dz23_private.privacy_database_home()']) await expect(app.query(query)).rejects.toMatchObject({ code: '42501' });
    } finally { await app.end(); }
    expect(await run('reaplicar', '--parou-em', stopped)).toMatchObject({ code: 0, answer: { liberado: true, estado: 'liberado' } });
  }, 60_000);

  it('registro mais antigo usado primeiro: o certo pede a confirmação escrita, junta o que só o banco sabe e libera', async () => {
    const copy = await snapshot();
    await eraseDayToDay();
    await close();
    const [right, old, oldStop] = [log, join(folder, 'antigo.jsonl'), stopped];
    await copyFile(right, old);
    await copyFile(erasureHeadPath(right), erasureHeadPath(old));
    await eraseMarina();
    await close();
    await restore(copy);
    log = old;
    expect(await run('reaplicar', '--parou-em', oldStop)).toMatchObject({ code: 0 });
    log = right;
    expect(await run('reaplicar', '--parou-em', stopped)).toMatchObject({ code: 2, answer: { motivo: expect.stringContaining('--acrescentar'), soNoBanco: { total: expect.any(Number) } } });
    expect(await run('reaplicar', '--parou-em', stopped, '--acrescentar', 'sim')).toMatchObject({ code: 1, answer: { code: 'PRIVACY_ERASURES_ADD_NOT_CONFIRMED' } });
    expect(await run('reaplicar', '--parou-em', stopped, '--acrescentar', ADD_PHRASE)).toMatchObject({ code: 0, answer: { liberado: true, pendentes: [] } });
    expect(await traces()).toEqual([]);
    expect(await run('exportar')).toMatchObject({ code: 0 });
  }, 60_000);

  it('hora da parada: recusada quando o banco ou o registro conhece um apagamento depois dela; a lista do que entra não leva identificador', async () => {
    await eraseDayToDay();
    await close();
    const [right, old, oldStop] = [log, join(folder, 'antigo.jsonl'), stopped];
    await copyFile(right, old);
    await copyFile(erasureHeadPath(right), erasureHeadPath(old));
    await admin.query('UPDATE public.workspace_records SET deleted_at = now() WHERE id = $1', [ids.kept]);
    // Uma cópia tirada agora, e um apagamento depois dela.
    const copy = await snapshot();
    await eraseMarina();
    await close();
    await restore(copy);
    log = old;
    const listed = { total: 1, registros: [{ numero: expect.any(Number), tipo: 'registro', em: expect.any(String) }] };
    const refused = await run('reaplicar', '--parou-em', oldStop);
    expect(refused).toMatchObject({ code: 2, answer: { soNoBanco: listed } });
    expect(JSON.stringify(refused.answer)).not.toContain(ids.kept);
    for (const flags of [[], ['--janela-conferida', 'Operadora']]) {
      expect(await run('reaplicar', '--parou-em', oldStop, '--acrescentar', ADD_PHRASE, ...flags)).toMatchObject({ code: 2, answer: { estado: 'restaurado', motivo: expect.stringContaining('anterior ao último apagamento conhecido') } });
    }
    expect(await run('reaplicar', '--parou-em', stopped, '--acrescentar', ADD_PHRASE)).toMatchObject({ code: 2, answer: { estado: 'conferindo', acrescentados: listed, janela: expect.stringContaining('encerrado antes da parada') } });
    log = right;
    expect(await run('reaplicar', '--parou-em', stopped)).toMatchObject({ code: 0, answer: { liberado: true } });
    expect(await traces()).toEqual([]);
  }, 60_000);

  it('banco em uso que passou a esperar: um comando o libera, com o registro atrasado ou sem registro nenhum, e nada muda nos dados', async () => {
    await eraseDayToDay();
    const now = new Date().toISOString();
    for (const [name, more] of [['apagamentos', []], ['nunca-houve', ['--ultima-exportacao', 'nunca']]] as const) {
      log = join(folder, `${name}.jsonl`);
      await admin.query("UPDATE dz23_private.privacy_erasure_origin SET home = repeat('0', 64)");
      const before = await stored();
      const refused = await run('reaplicar', '--parou-em', now, '--janela-conferida', 'Operadora');
      expect(refused.code, name).not.toBe(0);
      if (more.length > 0) expect(await run('reaplicar', '--parou-em', now, '--janela-conferida', 'Operadora', '--acrescentar', ADD_PHRASE)).toMatchObject({ code: 1, answer: { code: 'ERASURE_LOG_MISSING' } });
      expect(await run('reaplicar', '--parou-em', now, '--janela-conferida', 'Operadora', '--acrescentar', ADD_PHRASE, ...more), name).toMatchObject({ code: 0, answer: { liberado: true, vieramDeVolta: 0 } });
      expect(await stored()).toEqual(before);
      expect(await run('exportar'), name).toMatchObject({ code: 0 });
    }
  }, 60_000);

  it('sem o encerramento o registro não cobre a parada, qualquer que seja a data; exportar depois dele também o desfaz', async () => {
    const copy = await snapshot();
    await eraseDayToDay();
    await close();
    await run('exportar');
    await restore(copy);
    expect(await run('reaplicar', '--parou-em', stopped)).toMatchObject({ code: 2, answer: { liberado: false, pendentes: [], janela: expect.stringContaining('não foi encerrado') } });
  }, 60_000);

  it('o encerramento espera o apagamento em curso, e ele entra no registro', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    let erased!: () => void;
    const started = new Promise<void>((resolve) => { erased = resolve; });
    const { sql } = await import('drizzle-orm');
    const erasing = database.withTenantScope(A, async (tx) => {
      await tx.execute(sql`UPDATE public.workspace_records SET deleted_at = now(), updated_by = 'dona' WHERE id = ${ids.task}::uuid`);
      erased();
      await gate;
    });
    await started;
    const closing = close();
    await expect(Promise.race([closing.then(() => 'terminou'), new Promise((resolve) => { setTimeout(() => resolve('esperando'), 700); })])).resolves.toBe('esperando');
    finish();
    await erasing;
    expect(await closing).toMatchObject({ code: 0, answer: { encerrado: true } });
    expect((await readErasureLog(log)).entries.map((entry) => entry.subjectId)).toContain(ids.task);
  }, 60_000);

  it('a cópia restaurada volta com a numeração atrás; o que for apagado depois de refazer recebe número novo', async () => {
    const copy = await snapshot();
    await eraseDayToDay();
    const { answer: { ultimo } } = await close();
    await restore(copy);
    await admin.query("SELECT pg_catalog.setval('dz23_private.privacy_erasures_sequence_seq', 1, false)");
    expect(await run('reaplicar', '--parou-em', stopped)).toMatchObject({ code: 0 });
    const { rows } = await admin.query('SELECT min(sequence)::int AS first FROM dz23_private.privacy_erasures');
    expect(rows[0].first).toBeGreaterThan(Number(ultimo));
    expect(await run('conferir')).toMatchObject({ code: 0 });
  }, 60_000);

  it('linha da Sofia sem empresa, apagada fora de uma empresa: entra no registro e é refeita', async () => {
    const [{ id }] = (await admin.query("INSERT INTO public.sofia_conversation_log (tenant_id, company_id, project, contact_wa_id, direction, message_id) VALUES ($1, NULL, 'p', '5511988776655', 'in', $2) RETURNING id::text AS id", [tenantId, `sem-empresa.${tenantId}`])).rows as [{ id: string }];
    const copy = await snapshot();
    await admin.query("SELECT set_config('dz23.tenant_id', '', false), set_config('dz23.company_id', '', false)");
    await admin.query("UPDATE public.sofia_conversation_log SET message_id = 'anonimizado:' || id::text, contact_wa_id = 'anonimizado' WHERE id = $1", [id]);
    expect((await admin.query('SELECT kind, tenant_id, company_id FROM dz23_private.privacy_erasures WHERE subject_id = $1', [id])).rows).toEqual([{ kind: 'registro_sofia', tenant_id: tenantId, company_id: A.companyId }]);
    await close();
    await restore(copy);
    expect(await run('reaplicar', '--parou-em', stopped)).toMatchObject({ code: 0, answer: { liberado: true, vieramDeVolta: 1, refeitos: 1 } });
    expect((await admin.query('SELECT message_id FROM public.sofia_conversation_log WHERE id = $1', [id])).rows).toEqual([{ message_id: `anonimizado:${id}` }]);
  }, 60_000);

  it('refazer grava a hora de agora e não deixa a conexão presa a uma empresa', async () => {
    const copy = await snapshot();
    await eraseMarina();
    await close();
    await restore(copy);
    expect(await run('reaplicar', '--parou-em', stopped)).toMatchObject({ code: 0 });
    await actAs();
    const { rows } = await admin.query('SELECT updated_at, completed_at, next_attempt_at FROM public.privacy_erase_jobs WHERE company_id = $1 AND created_by = $2', [A.companyId, ERASURE_REPLAY_ACTOR]);
    expect(rows.length).toBeGreaterThan(0);
    // A próxima tentativa fica no máximo a seis horas; nada é gravado com data adiantada.
    for (const row of rows) for (const at of [row.updated_at, row.completed_at]) expect((at as Date | null)?.getTime() ?? 0).toBeLessThan(Date.now() + 60_000);
    const { entries } = await readErasureLog(log);
    expect(entries.length).toBeGreaterThan(0);
    expect(await storedErasures(admin, entries)).toEqual([]);
    expect((await admin.query("SELECT current_setting('dz23.tenant_id', true) AS tenant, current_setting('dz23.company_id', true) AS company")).rows).toEqual([{ tenant: '', company: '' }]);
  }, 60_000);

  it('o registro interno só recebe linha nova, e a aplicação não o lê nem escreve', async () => {
    await eraseDayToDay();
    for (const statement of ['DELETE FROM dz23_private.privacy_erasures', 'UPDATE dz23_private.privacy_erasures SET erased_at = now()', 'TRUNCATE dz23_private.privacy_erasures']) {
      await expect(admin.query(statement)).rejects.toThrow();
    }
    for (const statement of ['SELECT 1 FROM dz23_private.privacy_erasures', 'DELETE FROM dz23_private.privacy_erasures']) {
      await expect(database.withTenantScope(A, (tx) => tx.execute(statement as never))).rejects.toMatchObject({ cause: { code: '42501' } });
    }
  });
});
