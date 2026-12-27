import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { DrizzleSofiaMediaRegistry, SOFIA_MEDIA_KEEP_DAYS } from '../api/src/ai/sofia/enterprise/multimodal/media-registry.js';
import { SofiaStorageMediaStore } from '../api/src/ai/sofia/enterprise/multimodal/storage-media.store.js';
import { AssetService, DrizzleAssetRepository } from '../api/src/assets/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleOmnichannelRepository, OmnichannelService } from '../api/src/omnichannel/index.js';
import { PrivacyEraseJobs, PrivacySubjectsService, drizzlePrivacySubjectsStore, partyConversationsEraser } from '../api/src/privacy/subject-requests/index.js';
import { eraseConversations } from '../api/src/privacy/subject-requests/party-conversations.eraser.js';
import { withCopies } from '../api/src/privacy/subject-requests/party-conversations.finder.js';
import { countExpiredSofiaMedia } from '../api/src/privacy/subject-requests/sofia-media.js';
import { runStorageOrphansCommand } from '../scripts/storage-orphans.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteLegalHolds } from './helpers/legal-hold-cleanup.js';

import type { StorageService } from '../api/src/storage/index.js';

/*
 * SEG-13 no Postgres real: o arquivo que o cliente manda à Sofia tem linha própria antes de existir, segue a mensagem, a conversa e a pessoa dele,
 * e só some da fila quando o armazenamento confirma. O que não tem dono é listado antes, e só sai com confirmação. Dados SINTETICOS.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const tenantId = randomUUID();
const A = { tenantId, companyId: randomUUID() };
const B = { tenantId, companyId: randomUUID() };
const NUMBER = '5511988776655';
const ROSA = '5511977665544';
const TABLES = ['privacy_erase_doubts', 'privacy_erase_jobs', 'privacy_retention_records', 'privacy_erase_suspensions', 'privacy_subject_requests', 'party_contacts', 'parties', 'inbox_number_changes', 'inbox_channel_outbox', 'inbox_messages', 'inbox_audit_events',
  'inbox_conversations', 'inbox_contacts', 'inbox_queues', 'workspace_activity_events', 'workspace_records', 'sofia_media_files', 'tenant_asset_audit_events', 'tenant_assets'];

describeWithDatabase('SEG-13: arquivo que o cliente manda à Sofia, no PostgreSQL', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  const objects = new Map<string, Uint8Array>();
  let down = false;
  const storage = {
    putObject: async ({ key, body }: { key: string; body: Uint8Array }) => { if (down) throw new Error('armazenamento fora do ar'); objects.set(key, body); },
    deleteObject: async (key: string) => { if (down) throw new Error('armazenamento fora do ar'); objects.delete(key); },
    getObject: async (key: string) => { const body = objects.get(key); if (down || !body) throw new Error('armazenamento fora do ar'); return { key, body }; },
    createSignedDownloadUrl: async ({ key }: { key: string }) => `https://media.example/${key}`,
    listObjects: async ({ startAfter = '', limit = 1000 }: { startAfter?: string; limit?: number }) => [...objects.keys()].sort().filter((key) => key > startAfter).slice(0, Math.min(limit, 2)),
    getConfig: () => ({ bucket: 'arquivos' }),
  } as unknown as StorageService;
  let database: DatabaseService;
  let store: SofiaStorageMediaStore;
  let jobs: PrivacyEraseJobs;
  let folder: string;

  const actAs = (scope: typeof A) => admin.query("SELECT set_config('dz23.tenant_id', $1, false), set_config('dz23.company_id', $2, false)", [scope.tenantId, scope.companyId]);
  const rows = async (text: string, values: unknown[] = []) => { await actAs(A); return (await admin.query(text, values)).rows as Array<Record<string, unknown>>; };
  const files = () => rows(`SELECT m.message_id, m.contact_wa_id, a.status, a.object_key, a.size_bytes::int AS size, round(extract(epoch FROM m.keep_until - m.created_at) / 86400)::int AS days
    FROM public.sofia_media_files AS m JOIN public.tenant_assets AS a ON a.id = m.id WHERE m.tenant_id = $1 ORDER BY m.message_id`, [tenantId]);
  const receive = (messageId: string, contactWaId = NUMBER, scope: { tenantId: string; companyId?: string } = A) =>
    store.storeInbound({ ...scope, provider: 'meta_whatsapp', messageId, contactWaId, media: { bytes: new TextEncoder().encode('foto'), mimeType: 'image/png', filename: 'rg.png', sourceProvider: 'meta_whatsapp' } });
  const party = async (name: string, phone: string) => {
    const id = randomUUID();
    await rows(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, phone, active, owner_id, created_by, updated_by) VALUES ($1, $2, $3, 'pf', ARRAY['customer'], $4, $5, true, 'dona', 'dona', 'dona')`, [id, tenantId, A.companyId, name, phone]);
    return id;
  };
  const thread = async (contactWaId: string, messageIds: string[]) => {
    const id = randomUUID();
    await rows("INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, 'whatsapp', $4::jsonb, 'sofia', 'sofia')",
      [id, tenantId, A.companyId, JSON.stringify({ recordType: 'inbox_thread', provider: 'meta_whatsapp', contactWaId, messages: messageIds.map((message) => ({ id: message, body: 'SINTETICO' })) })]);
    return id;
  };
  const cleanup = async () => {
    await deleteLegalHolds(admin, [A, B]);
    await admin.query('BEGIN');
    try {
      for (const table of ['inbox_audit_events', 'tenant_asset_audit_events']) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const scope of [A, B]) for (const table of TABLES) { await actAs(scope); await admin.query(`DELETE FROM public.${table} WHERE tenant_id::text = $1`, [tenantId]); }
      for (const table of ['inbox_audit_events', 'tenant_asset_audit_events']) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  };

  beforeAll(async () => {
    await admin.connect();
    await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino', 'active')", [tenantId, `seg13-${tenantId}`]);
    for (const { companyId } of [A, B]) await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa', 'active')", [companyId, tenantId, `seg13-${companyId}`]);
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '4', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    store = new SofiaStorageMediaStore(storage, new DrizzleSofiaMediaRegistry(database));
    const assets = new AssetService(new DrizzleAssetRepository(database), storage);
    jobs = new PrivacyEraseJobs(database, { memoryEnabled: () => false, forgetMemory: async () => false,
      removeFile: async ({ scope, assetId, actorId, requestId }) => { await assets.remove({ ...scope, id: assetId, actorId, requestId, forgetName: true }); } });
  }, 60_000);
  beforeEach(async () => {
    await cleanup();
    objects.clear();
    down = false;
    if (folder) await rm(folder, { recursive: true, force: true });
    folder = await mkdtemp(join(tmpdir(), 'dz23-sem-dono-'));
  });
  afterAll(async () => {
    await cleanup().catch(() => undefined);
    if (folder) await rm(folder, { recursive: true, force: true });
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('a linha nasce antes do arquivo, com empresa, mensagem, contato, tamanho e prazo; a mesma mensagem de novo não duplica', async () => {
    down = true;
    await expect(receive('wamid.1')).resolves.toBeUndefined();
    expect(await files()).toMatchObject([{ message_id: 'wamid.1', status: 'pending' }]);
    down = false;
    const [first, again] = [await receive('wamid.1'), await receive('wamid.1')];
    expect(first).toMatchObject({ objectKey: expect.stringMatching(new RegExp(`^tenants/${tenantId}/companies/${A.companyId}/sofia-media/`, 'u')), signedUrl: expect.any(String) });
    expect(again!.objectKey).toBe(first!.objectKey);
    // Entregue duas vezes ao mesmo tempo: a gravação fica presa até as duas terem chegado, e as duas recebem o mesmo arquivo.
    await admin.query('BEGIN');
    await admin.query('LOCK TABLE public.sofia_media_files IN SHARE ROW EXCLUSIVE MODE');
    const both = Promise.all([receive('wamid.2'), receive('wamid.2')]);
    try {
      await vi.waitFor(async () => expect((await rows('SELECT count(*)::int AS waiting FROM pg_catalog.pg_locks WHERE NOT granted AND database = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())', []))[0]).toEqual({ waiting: 2 }), { timeout: 8_000, interval: 50 });
    } finally {
      await admin.query('COMMIT');
    }
    const [one, other] = await both;
    expect(one).toMatchObject({ objectKey: expect.any(String) });
    expect(other?.objectKey).toBe(one!.objectKey);
    expect(await files()).toEqual([1, 2].map((number) => ({ message_id: `wamid.${number}`, contact_wa_id: NUMBER, status: 'ready', object_key: expect.any(String), size: 4, days: SOFIA_MEDIA_KEEP_DAYS })));
    expect([...objects.keys()].sort()).toEqual((await files()).map((file) => file.object_key).sort());
    await expect(receive('wamid.3', NUMBER, { tenantId })).resolves.toBeUndefined();
    expect(objects.size).toBe(2);
  });

  it('o pedido do titular leva os arquivos dele, com o contato junto; os de outra pessoa e os de outra empresa ficam', async () => {
    const marina = await party('Marina Alves', '(11) 98877-6655');
    await thread(NUMBER, ['wamid.1']);
    // Um arquivo cuja conversa já não está guardada: chega-se a ele pelo número de quem mandou.
    for (const id of ['wamid.1', 'wamid.solto']) await receive(id);
    const others = [(await receive('wamid.rosa', ROSA))!.objectKey, (await receive('wamid.b', NUMBER, B))!.objectKey];
    const service = new PrivacySubjectsService<unknown>(drizzlePrivacySubjectsStore(database) as never, undefined, [], [partyConversationsEraser(jobs)], jobs);
    const context = { scope: A, actorId: 'dona', authorizeParty: () => undefined, audit: async () => undefined };
    const { request } = await service.open(context, { requesterName: 'Titular', channel: 'email', type: 'anonimizacao', partyId: marina });
    down = true;
    await expect(service.anonymize(context, marina, { requestId: request.id, confirm: true })).resolves.toMatchObject({ request: { status: expect.not.stringMatching(/^concluido$/u) } });
    // O armazenamento falhou: nada se perde de vista, e a fila tenta de novo.
    expect(objects.size).toBe(4);
    expect(await rows("SELECT status, jsonb_array_length(file_ids) AS files FROM public.privacy_erase_jobs WHERE tenant_id = $1", [tenantId])).toEqual([{ status: 'incompleto', files: 2 }]);
    down = false;
    await jobs.resume(A, request.id);
    expect([...objects.keys()].sort()).toEqual(others.sort());
    expect(await rows("SELECT status, jsonb_array_length(file_ids) AS files FROM public.privacy_erase_jobs WHERE tenant_id = $1", [tenantId])).toEqual([{ status: 'concluido', files: 0 }]);
    expect(await files()).toMatchObject([{ message_id: 'wamid.rosa' }]);
    expect(await rows("SELECT filename, object_key FROM public.tenant_assets WHERE tenant_id = $1 AND status = 'deleted' AND (filename = 'rg.png' OR object_key LIKE 'tenants/%')", [tenantId])).toEqual([]);
  });

  it('a conversa apagada leva o arquivo dela; processo aberto da pessoa segura, e a rotina termina depois do encerramento', async () => {
    const marina = await party('Marina Alves', '(11) 98877-6655');
    const talk = await thread(NUMBER, ['wamid.1']);
    const file = (await receive('wamid.1'))!.objectKey;
    const kept = (await receive('wamid.rosa', ROSA))!.objectKey;
    await database.withTenantScope(A, async (tx) => { await eraseConversations(tx, jobs, { scope: A, targets: { ...await withCopies(tx, A, [talk]), partyIds: [marina] }, actorId: 'dona', requestId: null }); });
    await rows("INSERT INTO public.privacy_legal_holds (tenant_id, company_id, party_id, reason, created_by, updated_by) VALUES ($1, $2, $3, 'processo_judicial', 'dona', 'dona')", [tenantId, A.companyId, marina]);
    await expect(jobs.runWithoutRequest(A)).resolves.toMatchObject({ done: 0, held: 1 });
    expect(objects.has(file)).toBe(true);
    await rows("UPDATE public.privacy_legal_holds SET released_at = now(), released_by = 'dona' WHERE party_id = $1", [marina]);
    await expect(jobs.runWithoutRequest(A)).resolves.toMatchObject({ done: 1 });
    expect([...objects.keys()]).toEqual([kept]);
  });

  it('o número muda de dono: o arquivo segue com o anterior; desfeita a troca, volta ao número', async () => {
    const queue = randomUUID();
    await rows("INSERT INTO public.inbox_queues (id, tenant_id, company_id, name) VALUES ($1, $2, $3, 'Fila')", [queue, tenantId, A.companyId]);
    const channels = new OmnichannelService(new DrizzleOmnichannelRepository(database));
    const old = await channels.ingest(A, 'meta_whatsapp', queue, { providerMessageId: 'wamid.1', idempotencyKey: `chave-${tenantId}`, sender: { externalId: NUMBER, phone: NUMBER, displayName: 'Marina' }, kind: 'text', body: 'SINTETICO', occurredAt: new Date() });
    await receive('wamid.1');
    await channels.numberChanged(A, old.conversationId, 'ana');
    await receive('wamid.novo');
    expect(await files()).toMatchObject([{ message_id: 'wamid.1', contact_wa_id: expect.stringMatching(/^anterior:/u) }, { message_id: 'wamid.novo', contact_wa_id: NUMBER }]);
    await channels.undoNumberChange(A, old.conversationId, 'ana');
    expect(await files()).toMatchObject([{ contact_wa_id: NUMBER }, { contact_wa_id: NUMBER }]);
  });

  it('a aplicação só alcança a própria empresa, só muda o endereço e não apaga a linha; o prazo vencido é só contado', async () => {
    await receive('wamid.1');
    const as = (scope: typeof A, query: ReturnType<typeof sql>) => database.withTenantScope(scope, (tx) => tx.execute(query));
    expect((await as(B, sql`SELECT 1 FROM public.sofia_media_files`)).rows).toEqual([]);
    for (const refused of [sql`DELETE FROM public.sofia_media_files`, sql`UPDATE public.sofia_media_files SET keep_until = now()`]) await expect(as(A, refused)).rejects.toMatchObject({ cause: { code: '42501' } });
    const count = () => database.withTenantScope(A, (tx) => countExpiredSofiaMedia(tx, A));
    expect(await count()).toEqual({ expired: 0, held: 0 });
    await rows("UPDATE public.sofia_media_files SET created_at = now() - interval '2 years', keep_until = now() - interval '1 day' WHERE tenant_id = $1", [tenantId]);
    expect(await count()).toEqual({ expired: 1, held: 0 });
    await rows("INSERT INTO public.privacy_legal_holds (tenant_id, company_id, party_id, reason, created_by, updated_by) VALUES ($1, $2, $3, 'processo_judicial', 'dona', 'dona')", [tenantId, A.companyId, await party('Rosa Lima', '(11) 97766-5544')]);
    expect(await count()).toEqual({ expired: 0, held: 1 });
    expect(objects.size).toBe(1);
  });

  describe('arquivos sem dono', () => {
    const env = { DATABASE_MIGRATION_URL: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL };
    const run = async (...argv: string[]) => {
      const lines: string[] = [];
      const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error')].map((spy) => spy.mockImplementation((line: unknown) => { lines.push(String(line)); }));
      try {
        const code = await runStorageOrphansCommand(env, argv, { storage });
        return { ...JSON.parse(lines.at(-1)!) as Record<string, unknown>, code };
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    };
    const own = (scope: typeof A, rest: string) => `tenants/${scope.tenantId}/companies/${scope.companyId}/${rest}`;
    const list = () => join(folder, 'lista.json');
    const age = async (hours: number) => { const value = JSON.parse(await readFile(list(), 'utf8')) as object; await writeFile(list(), JSON.stringify({ ...value, listedAt: new Date(Date.now() - hours * 3_600_000).toISOString() })); };

    it('lista sem apagar, exige a quantidade e um dia de espera, confere de novo e respeita o processo aberto', async () => {
      const owned = (await receive('wamid.1'))!.objectKey;
      const [lost, late, other] = [own(A, 'sofia-media/2026/perdido-rg.png'), own(A, 'sofia-media/2026/linha-depois.png'), own(B, 'reports/2026/perdido.csv')];
      const staying = [own(A, 'documents/2026/sem-linha.pdf'), `fiscal/${tenantId}/${A.companyId}/nota.xml`, 'backup/estranho.bin'];
      for (const key of [lost, late, other, ...staying]) objects.set(key, new Uint8Array());
      expect(await run('listar', '--arquivo', list())).toMatchObject({ code: 0, arquivos: 7, semDono: 5, podemSair: 3, naoReconhecidos: 1, porTipo: { 'sofia-media': 2, reports: 1, documents: 1, fiscal: 1 } });
      expect(objects.size).toBe(7);
      expect(await run('listar', '--arquivo', list())).toMatchObject({ code: 1 });
      expect(await run('apagar', '--arquivo', list(), '--confirmo', '3')).toMatchObject({ code: 1, message: expect.stringContaining('24 horas') });
      await age(25);
      expect(await run('apagar', '--arquivo', list(), '--confirmo', '2')).toMatchObject({ code: 1, message: expect.stringContaining('3 arquivo') });
      expect(await run('apagar', '--arquivo', list())).toMatchObject({ code: 1 });
      expect(objects.size).toBe(7);
      // Ganhou dono depois da lista; a outra empresa tem processo aberto.
      await rows(`INSERT INTO public.tenant_assets (id, tenant_id, company_id, purpose, object_key, filename, mime_type, size_bytes, sha256, status, created_by, created_at) VALUES ($1, $2, $3, 'attachment', $4, 'x.png', 'image/png', 1, repeat('a', 64), 'ready', 'dona', now())`, [randomUUID(), tenantId, A.companyId, late]);
      const suspect = randomUUID();
      await actAs(B);
      await admin.query("INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by) VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Parte', 'dona', 'dona', 'dona')", [suspect, tenantId, B.companyId]);
      await admin.query("INSERT INTO public.privacy_legal_holds (tenant_id, company_id, party_id, reason, created_by, updated_by) VALUES ($1, $2, $3, 'processo_judicial', 'dona', 'dona')", [tenantId, B.companyId, suspect]);
      expect(await run('apagar', '--arquivo', list(), '--confirmo', '3')).toMatchObject({ code: 2, apagados: 1, agoraTemDono: 1, presosPorProcesso: 1, falharam: 0 });
      expect([...objects.keys()].sort()).toEqual([owned, late, other, ...staying].sort());
    });

    describe('de antes da linha de dono, citados numa conversa', () => {
      const photo = new TextEncoder().encode('foto');
      const old = (name: string, scope = A) => own(scope, `sofia-media/2026/11/${name}`);
      const talk = async (messages: Array<Record<string, unknown>>, data: Record<string, unknown> = {}) => {
        const id = randomUUID();
        await rows("INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, 'whatsapp', $4::jsonb, 'sofia', 'sofia')",
          [id, tenantId, A.companyId, JSON.stringify({ recordType: 'inbox_thread', provider: 'meta_whatsapp', contactWaId: NUMBER, messages, ...data })]);
        return id;
      };
      const media = (filename: string, url = `https://media.example/${filename}`) => ({ media: { url, mimeType: 'image/png', filename } });

      it('não entram na lista e ganham a linha de dono pela mensagem; o que só é citado pelo endereço fica protegido', async () => {
        const [byMessage, byAddress, byInbox, separated, loose] = [old('wamid_A_1_-rg.png'), old('sem-mensagem.png'), old('wamid_inbox-foto.png'), old('wamid_antigo-cnh.png'), old('wamid_ninguem-x.png')];
        for (const key of [byMessage, byAddress, byInbox, separated, loose]) objects.set(key, photo);
        await talk([{ id: 'wamid.A/1=', body: 'SINTETICO', at: '2026-11-10T12:00:00.000Z', ...media('rg.png') }, { id: 'outra', ...media('y.png', `https://media.example/${byAddress}?assinatura=1`) }]);
        await talk([{ id: 'wamid.antigo', ...media('cnh.png') }], { contactWaId: `anterior:${randomUUID()}:${randomUUID()}`, previousContactWaId: NUMBER });
        const [contact, conversation, queue] = [randomUUID(), randomUUID(), randomUUID()];
        await rows("INSERT INTO public.inbox_queues (id, tenant_id, company_id, name) VALUES ($1, $2, $3, 'Fila')", [queue, tenantId, A.companyId]);
        await rows("INSERT INTO public.inbox_contacts (id, tenant_id, company_id, channel, external_id, display_name, phone) VALUES ($1, $2, $3, 'meta_whatsapp', $4, 'Marina', $4)", [contact, tenantId, A.companyId, NUMBER]);
        await rows("INSERT INTO public.inbox_conversations (id, tenant_id, company_id, contact_id, queue_id, channel, provider_conversation_id, customer_name) VALUES ($1, $2, $3, $4, $5, 'meta_whatsapp', $6, 'Marina')", [conversation, tenantId, A.companyId, contact, queue, NUMBER]);
        await rows("INSERT INTO public.inbox_messages (tenant_id, company_id, conversation_id, provider_message_id, direction, kind, body, idempotency_key) VALUES ($1, $2, $3, 'wamid.inbox', 'inbound', 'text', 'SINTETICO', 'wamid.inbox')", [tenantId, A.companyId, conversation]);
        expect(await run('listar', '--arquivo', list())).toMatchObject({ code: 0, arquivos: 5, semDono: 1, podemSair: 1, emConversa: 4, ganharamDono: 1 });
        expect((JSON.parse(await readFile(list(), 'utf8')) as { keys: string[] }).keys).toEqual([loose]);
        expect(await files()).toEqual([{ message_id: 'wamid.A/1=', contact_wa_id: NUMBER, status: 'ready', object_key: byMessage, size: photo.byteLength, days: SOFIA_MEDIA_KEEP_DAYS }]);
        // Repetir não cria outra linha.
        expect(await run('listar', '--arquivo', join(folder, 'de-novo.json'))).toMatchObject({ code: 0, semDono: 1, emConversa: 3, ganharamDono: 0 });
        await age(25);
        expect(await run('apagar', '--arquivo', list(), '--confirmo', '1')).toMatchObject({ code: 0, apagados: 1 });
        expect([...objects.keys()].sort()).toEqual([byMessage, byAddress, byInbox, separated].sort());
      });

      it('o citado depois da lista é recusado na hora de apagar; excluída a conversa, sai', async () => {
        const key = old('wamid_depois-rg.png');
        objects.set(key, photo);
        expect(await run('listar', '--arquivo', list())).toMatchObject({ podemSair: 1, emConversa: 0 });
        await age(25);
        const id = await talk([{ id: 'wamid.depois', ...media('rg.png') }]);
        expect(await run('apagar', '--arquivo', list(), '--confirmo', '1')).toMatchObject({ code: 2, apagados: 0, emConversa: 1, agoraTemDono: 0 });
        expect(objects.has(key)).toBe(true);
        await rows('UPDATE public.workspace_records SET deleted_at = now() WHERE id = $1', [id]);
        expect(await run('apagar', '--arquivo', list(), '--confirmo', '1')).toMatchObject({ code: 0, apagados: 1, emConversa: 0 });
        expect(objects.size).toBe(0);
      });

      it('conferir e apagar é um passo só: o processo registrado no meio espera', async () => {
        const key = old('wamid_junto-rg.png');
        objects.set(key, photo);
        await run('listar', '--arquivo', list());
        await age(25);
        let locked: unknown;
        const deleting = vi.spyOn(storage, 'deleteObject').mockImplementation(async (removed) => {
          locked = (await admin.query("SELECT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended($1, 0)) AS free", [`dz23:legal_holds:${tenantId}:${A.companyId}`])).rows[0].free;
          objects.delete(removed);
        });
        try { expect(await run('apagar', '--arquivo', list(), '--confirmo', '1')).toMatchObject({ code: 0, apagados: 1 }); } finally { deleting.mockRestore(); }
        expect(locked).toBe(false);
      });
    });

    it('lista de outro armazenamento, ou com chave que não pode sair, é recusada; falha do armazenamento é contada e dá para repetir', async () => {
      const lost = own(A, 'finance/documents/titulo/perdido.pdf');
      objects.set(lost, new Uint8Array());
      await run('listar', '--arquivo', list());
      await age(25);
      const good = await readFile(list(), 'utf8');
      const value = JSON.parse(good) as { keys: string[] };
      for (const wrong of [{ ...value, bucket: 'outro' }, { ...value, keys: [own(A, 'documents/2026/x.pdf')] }, { ...value, keys: ['solto.bin'] }]) {
        await writeFile(list(), JSON.stringify(wrong));
        expect(await run('apagar', '--arquivo', list(), '--confirmo', '1')).toMatchObject({ code: 1 });
      }
      await writeFile(list(), good);
      down = true;
      expect(await run('apagar', '--arquivo', list(), '--confirmo', '1')).toMatchObject({ code: 2, falharam: 1 });
      down = false;
      expect(await run('apagar', '--arquivo', list(), '--confirmo', '1')).toMatchObject({ code: 0, apagados: 1 });
      expect(objects.size).toBe(0);
    });
  });
});
