import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { QdrantMemoryService, memoryOwner } from '../api/src/ai/memory/index.js';
import { conversationMemoryId } from '../api/src/ai/sofia/memory/forget-record-memory.js';
import { AssetService, DrizzleAssetRepository } from '../api/src/assets/index.js';
import { JwtTokenIssuer, hashSessionToken } from '../api/src/auth/index.js';
import { conversationErasePorts, sofiaForgetExecutor } from '../api/src/composition/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { PrivacyEraseJobs, PrivacySubjectsService, drizzlePrivacySubjectsStore, partyConversationsEraser } from '../api/src/privacy/subject-requests/index.js';
import { createJwtAuthConfig } from '../api/src/security/index.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { MemoryIndex } from './helpers/ai-memory-index.js';
import { buildTestApp } from './helpers/app.js';
import { ERASE_PATHS } from './helpers/caminhos-de-exclusao.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { PrivacyContext } from '../api/src/privacy/subject-requests/index.js';
import type { StorageService } from '../api/src/storage/index.js';
import type { ErasePath } from './helpers/caminhos-de-exclusao.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * R-SEG-19 no Postgres real: {como a conversa se liga à pessoa} × {caminho que apaga} × {de quem é o processo}. Com o processo aberto,
 * conversa, mensagens, memória e arquivo ficam como estavam; sem processo, o mesmo caminho apaga. Dados SINTETICOS.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

/** `cliente`/`cadastro`: vínculo no registro da Sofia; `mensagem`: o registro ligado não tem o número; `contato`: o número está num contato; `guardado`: só no processo. */
const LINKS = ['cliente', 'cadastro', 'mensagem', 'contato', 'guardado'] as const;
type Link = typeof LINKS[number];
type Holder = 'ligada' | 'dono' | null;
interface Scene { ligada: string; dono: string; phone: string; talk: string; record: string; file: string; message: string; memory: string }

/** Sem processo estes não apagam: número de dois cadastros fica em dúvida, e sem processo nada liga o número antigo à pessoa. */
const nothingToErase = (link: Link, path: ErasePath): boolean => (link === 'contato' && /^(titular|cliente|rotina-titular)/u.test(path)) || (link === 'guardado' && path.endsWith('-ligada'));
/** O número antigo só é conhecido com o processo: registrado depois, não alcança a conversa que já saiu do banco. */
const linkedTooLate = (link: Link, path: ErasePath, holder: Holder): boolean => link === 'guardado' && holder === 'ligada' && path.startsWith('rotina');

describeWithDatabase('R-SEG-19: todo caminho que apaga confere as pessoas que a conversa alcança', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  const index = new MemoryIndex();
  const removed: string[] = [];
  let http: Awaited<ReturnType<typeof buildTestApp>>;
  let send: (method: 'DELETE' | 'PATCH', url: string, payload?: Record<string, unknown>) => Promise<{ statusCode: number; body: string }>;
  let eraser: PrivacyEraseJobs;
  let service: PrivacySubjectsService<unknown>;
  let context: PrivacyContext;
  let A: EstoqueScope;
  let B: EstoqueScope;
  let queue: string;
  let sequence = 0;

  const mine = () => adminCompanyScope(admin, A);
  const own = () => [A.tenantId, A.companyId];
  const nextPhone = () => { sequence += 1; return `119${String(40_000_000 + sequence)}`; };

  async function party(name: string, phone: string): Promise<string> {
    const id = randomUUID();
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, phone, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], $4, $5, 'dona', 'dona', 'dona')`, [id, ...own(), `${name} SINTETICO`, phone]);
    return id;
  }

  /** A mesma conversa nos dois lugares em que ela mora: a caixa de entrada (com um arquivo) e o registro da Sofia. */
  async function scene(link: Link): Promise<Scene> {
    await mine();
    const phone = nextPhone();
    const [talk, record, file, contact] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const message = `wamid.${record}`;
    const dono = await party('Dono', phone);
    const ligada = await party('Ligada', link === 'guardado' ? phone : nextPhone());
    if (link === 'contato') await admin.query("INSERT INTO public.party_contacts (tenant_id, company_id, party_id, name, phone, created_by, updated_by) VALUES ($1, $2, $3, 'Recado', $4, 'dona', 'dona')", [...own(), ligada, phone]);
    await admin.query(`INSERT INTO public.tenant_assets (id, tenant_id, company_id, purpose, object_key, filename, mime_type, size_bytes, sha256, status, created_by, created_at, completed_at)
      VALUES ($1, $2, $3, 'attachment', $4, 'arquivo.pdf', 'application/pdf', 10, $5, 'ready', 'dona', now(), now())`, [file, ...own(), `chave/${file}`, 'a'.repeat(64)]);
    await admin.query("INSERT INTO public.inbox_contacts (id, tenant_id, company_id, channel, external_id, display_name) VALUES ($1, $2, $3, 'meta_whatsapp', $4, 'SINTETICO')", [contact, ...own(), `55${phone}`]);
    await admin.query("INSERT INTO public.inbox_conversations (id, tenant_id, company_id, contact_id, queue_id, channel, provider_conversation_id, customer_name) VALUES ($1, $2, $3, $4, $5, 'meta_whatsapp', $6, 'SINTETICO')", [talk, ...own(), contact, queue, `55${phone}`]);
    await admin.query("INSERT INTO public.inbox_messages (tenant_id, company_id, conversation_id, provider_message_id, direction, body, idempotency_key) VALUES ($1, $2, $3, $4, 'inbound', 'recado SINTETICO', $4)", [...own(), talk, message]);
    await admin.query("INSERT INTO public.inbox_messages (tenant_id, company_id, conversation_id, direction, kind, body, delivery_status, idempotency_key, media_asset_id) VALUES ($1, $2, $3, 'outbound', 'document', 'Segue', 'queued', $4, $5)", [...own(), talk, `envio-${file}`, file]);
    const links = { cliente: { customerId: ligada }, cadastro: { clientId: ligada }, mensagem: { customerId: ligada }, contato: {}, guardado: {} }[link];
    await admin.query("INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, 'whatsapp', $4::jsonb, 'sofia', 'sofia')",
      [record, ...own(), JSON.stringify({ recordType: 'inbox_thread', provider: 'meta_whatsapp', status: 'open', messages: [{ id: message, body: 'recado SINTETICO' }], ...(link === 'mensagem' ? {} : { contactWaId: `55${phone}` }), ...links })]);
    const memory = conversationMemoryId('meta_whatsapp', message, 'in');
    const collection = http.app.aiMemory.collectionName(A.tenantId, 'conversations');
    if (!index.documents.has(collection)) await index.createCollection({ collectionName: collection });
    await index.upsertDocument(collection, { id: memory, tenantId: A.tenantId, module: 'conversations', content: memory, metadata: memoryOwner(A.tenantId, A.companyId), vector: [1] });
    return { ligada, dono, phone, talk, record, file, message, memory };
  }

  async function lawsuit(partyId: string): Promise<string> {
    const id = randomUUID();
    await mine();
    await admin.query(`INSERT INTO public.privacy_legal_holds (id, tenant_id, company_id, party_id, reason, created_at, created_by, updated_by) VALUES ($1, $2, $3, $4, 'processo_judicial', clock_timestamp(), 'dona', 'dona')`, [id, ...own(), partyId]);
    return id;
  }
  const endLawsuits = async () => { await mine(); await admin.query("UPDATE public.privacy_legal_holds SET released_at = now(), released_by = 'dona' WHERE tenant_id = $1 AND company_id = $2 AND released_at IS NULL", own()); };

  /** Tudo o que existe da conversa, nos dois lugares, na memória e no armazenamento. */
  async function kept(on: Scene): Promise<string> {
    await mine();
    const { rows } = await admin.query(`
      SELECT 'conversa' AS place, to_jsonb(c) - 'updated_at' AS row FROM public.inbox_conversations AS c WHERE id = $1
      UNION ALL SELECT 'mensagem', to_jsonb(m) FROM public.inbox_messages AS m WHERE conversation_id = $1
      UNION ALL SELECT 'registro', to_jsonb(w) - 'updated_at' FROM public.workspace_records AS w WHERE id = $2`, [on.talk, on.record]);
    return JSON.stringify([rows.map((row) => JSON.stringify(row)).sort(), index.all().split('\n').includes(on.memory), removed.includes(`chave/${on.file}`)]);
  }

  const later = () => { sequence += 1; return new Date(Date.now() + sequence * 86_400_000); };
  async function anonymize(partyId: string): Promise<unknown> {
    const { request } = await service.open(context, { requesterName: 'Titular', channel: 'email', type: 'anonimizacao', partyId });
    return service.anonymize(context, partyId, { requestId: request.id, confirm: true });
  }
  const forget = (target: Record<string, unknown>) => sofiaForgetExecutor(http.app)({ ...A, requestedBy: 'dona', ...target } as never);
  const call = async (method: 'DELETE' | 'PATCH', url: string, payload?: Record<string, unknown>) => {
    const response = await send(method, url, payload);
    if (response.statusCode >= 300) throw Object.assign(new Error(response.body), { code: /PRIVACY_LEGAL_HOLD/u.test(response.body) ? 'PRIVACY_LEGAL_HOLD' : 'OUTRO', statusCode: response.statusCode });
  };
  const RUN: Record<Exclude<ErasePath, 'rotina-esquecer' | 'rotina-titular'>, (on: Scene) => Promise<unknown>> = {
    'titular-dono': (on) => anonymize(on.dono),
    'titular-ligada': (on) => anonymize(on.ligada),
    'cliente-dono': (on) => forget({ scope: 'customer', customerId: on.dono }),
    'cliente-ligada': (on) => forget({ scope: 'customer', customerId: on.ligada }),
    'conversa-caixa': (on) => forget({ scope: 'conversation', conversationId: on.talk }),
    'conversa-registro': (on) => forget({ scope: 'conversation', conversationId: on.record }),
    'api-excluir-conversa': (on) => call('DELETE', `/api/whatsapp/${on.record}`),
    'api-editar-conversa': (on) => call('PATCH', `/api/whatsapp/${on.record}`, { messages: [] }),
    'api-excluir-arquivo': (on) => call('DELETE', `/api/assets/${on.file}`),
    'memoria-item': (on) => forget({ scope: 'memory_document', documentId: on.memory }),
    'memoria-modulo': () => forget({ scope: 'module', module: 'conversations' }),
    'memoria-empresa': () => forget({ scope: 'company' }),
    'memoria-inquilino': () => forget({ scope: 'tenant', companyId: undefined, explicitAllowTenantWide: true }),
  };
  /** Pessoa com processo, ou nada; o cadastro de quem teve o número já traz outro. */
  async function hold(on: Scene, link: Link, holder: Holder): Promise<void> {
    if (holder !== null) await lawsuit(on[holder]);
    if (link === 'guardado') await admin.query("UPDATE public.parties SET phone = $2 WHERE id = $1 AND phone IS NOT NULL", [on.ligada, nextPhone()]);
  }

  beforeAll(async () => {
    await admin.connect();
    const { scopes } = await createTenantWithCompanies(admin, 'seg13-matriz', 2);
    [A, B] = [scopes[0]!, scopes[1]!];
    queue = randomUUID();
    await mine();
    await admin.query("INSERT INTO public.inbox_queues (id, tenant_id, company_id, name) VALUES ($1, $2, $3, 'Fila')", [queue, ...own()]);

    http = await buildTestApp({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '4', DATABASE_STATEMENT_TIMEOUT: '10000' },
      { billing: cobrancaComPlano('business', A.tenantId, A.companyId), moduleAccess: new InMemoryWorkspaceModuleAccessService() });
    const storage = { deleteObject: async (key: string) => { removed.push(key); } } as unknown as StorageService;
    const memory = new QdrantMemoryService(ConfigService.fromEnv(validEnv({ AI_MEMORY_ENABLED: 'true' })), index);
    Object.assign(http.app, { assets: new AssetService(new DrizzleAssetRepository(http.app.database), storage), aiMemory: memory });
    const owner = PRESET_PROFILES.dono;
    vi.spyOn(http.app.access, 'forRequest').mockResolvedValue({ profileId: 'preset:dono', profileName: owner.name, isOwner: owner.isOwner,
      grants: owner.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
    const user = randomUUID();
    await admin.query("INSERT INTO public.users (id, email, name, status) VALUES ($1, $2, 'Dona', 'active')", [user, `${user}@example.com`]);
    await admin.query("INSERT INTO public.tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'manager', 'active')", [randomUUID(), A.tenantId, user]);
    await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'manager', 'active')", [randomUUID(), ...own(), user]);
    const session = await http.sessions.createSession({ userId: user, tenantId: A.tenantId, companyIds: [A.companyId], role: 'manager', metadata: {}, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    const issued = await new JwtTokenIssuer(createJwtAuthConfig(http.config)).issueTokenPair({ session, allowedRoles: ['manager'] });
    if (!issued.success) throw new Error('sessão de teste não criada');
    await http.sessions.markRefreshRotated({ sessionId: session.id, refreshTokenHash: hashSessionToken(issued.tokens.refreshToken), refreshTokenVersion: session.refreshTokenVersion + 1 });
    send = (method, url, payload) => http.app.inject({ method, url, headers: { authorization: `Bearer ${issued.tokens.accessToken}` }, ...(payload ? { payload } : {}) });

    context = { scope: A, actorId: 'dona', authorizeParty: () => undefined, audit: async () => undefined };
    eraser = new PrivacyEraseJobs(http.app.database, conversationErasePorts(http.app));
    service = new PrivacySubjectsService<unknown>(drizzlePrivacySubjectsStore(http.app.database) as never, undefined, [], [partyConversationsEraser(eraser)], eraser);
  }, 120_000);

  afterAll(async () => {
    await admin.query('ALTER TABLE public.privacy_legal_holds DISABLE TRIGGER trg_privacy_legal_holds_guard').catch(() => undefined);
    for (const scope of [B, A]) for (const table of ['privacy_erase_suspensions', 'privacy_erase_jobs', 'privacy_legal_holds', 'privacy_retention_records', 'privacy_subject_requests', 'inbox_messages', 'inbox_conversations', 'inbox_contacts',
      'inbox_queues', 'tenant_assets', 'party_contacts', 'workspace_activity_events', 'workspace_records']) {
      await adminCompanyScope(admin, scope);
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id::text = $1`, [scope.tenantId]).catch(() => undefined);
    }
    await admin.query('ALTER TABLE public.privacy_legal_holds ENABLE TRIGGER trg_privacy_legal_holds_guard').catch(() => undefined);
    await cleanupEstoqueTenant(admin, A.tenantId, [A.companyId, B.companyId]).catch(() => undefined);
    await http?.close().catch(() => undefined);
    await admin.end();
  }, 120_000);

  afterEach(async () => { index.down = false; await endLawsuits(); await eraser.runDue(A, { now: later() }); });

  /** O caminho com o processo aberto (ou sem ele): o que havia antes e o que há depois. */
  async function walk(link: Link, path: ErasePath, holder: Holder): Promise<{ before: string; after: string }> {
    const on = await scene(link);
    try {
      if (path === 'rotina-esquecer' || path === 'rotina-titular') {
        // A memória cai no meio: o banco já foi limpo e a rotina termina depois. O processo chega entre os dois.
        if (link === 'guardado') await hold(on, link, null);
        index.down = true;
        if (path === 'rotina-esquecer') await expect(RUN['conversa-caixa'](on)).rejects.toMatchObject({ code: 'SOFIA_FORGET_INCOMPLETE' });
        else await RUN['titular-dono'](on);
        index.down = false;
        removed.splice(0, removed.length, ...removed.filter((key) => key !== `chave/${on.file}`));
        await hold(on, link, holder);
        const before = await kept(on);
        await eraser.runDue(A, { now: later() });
        return { before, after: await kept(on) };
      }
      await hold(on, link, holder);
      const before = await kept(on);
      try {
        await RUN[path](on);
      } catch (error) {
        if (holder === null) throw error;
        expect(error).toMatchObject({ code: 'PRIVACY_LEGAL_HOLD', statusCode: 409 });
      }
      return { before, after: await kept(on) };
    } finally {
      index.down = false;
      await endLawsuits();
      await eraser.runDue(A, { now: later() });
    }
  }

  describe.each(LINKS)('ligada por %s', (link) => {
    it.each(ERASE_PATHS)('%s', async (path) => {
      for (const holder of ['ligada', 'dono'] as const) {
        if (linkedTooLate(link, path, holder)) continue;
        const { before, after } = await walk(link, path, holder);
        expect(after, `processo de: ${holder}`).toBe(before);
      }
      const { before, after } = await walk(link, path, null);
      if (nothingToErase(link, path)) expect(after).toBe(before);
      else expect(after, 'sem processo, apaga').not.toBe(before);
    }, 60_000);
  });

  it('a conversa que fica é contada na resposta ao titular, sem citar processo', async () => {
    const on = await scene('cliente');
    await lawsuit(on.ligada);
    await anonymize(on.dono);
    await mine();
    const { response } = (await admin.query('SELECT response FROM public.privacy_subject_requests WHERE party_id = $1', [on.dono])).rows[0];
    expect(response).toContain('Outras 2 ficaram como estão');
    expect(response).not.toMatch(/processo/iu);
  });

  it('telefone antigo informado no registro do processo guarda as conversas dele e some no encerramento', async () => {
    const on = await scene('guardado');
    await hold(on, 'guardado', null);
    const { id } = await service.openLegalHold(context, on.ligada, { reason: 'processo_judicial', previousPhones: [`(11) ${on.phone.slice(2)}`] });
    const before = await kept(on);
    await expect(RUN['conversa-caixa'](on)).rejects.toMatchObject({ code: 'PRIVACY_LEGAL_HOLD' });
    await anonymize(on.dono);
    expect(await kept(on)).toBe(before);
    await endLawsuits();
    await mine();
    expect((await admin.query('SELECT 1 FROM public.privacy_legal_hold_links WHERE hold_id = $1', [id])).rows).toEqual([]);
  });

  const register = (partyId: string) => service.openLegalHold(context, partyId, { reason: 'processo_judicial' });
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('processo da pessoa ligada registrado durante o apagamento do dono do número espera ele acabar', async () => {
    const on = await scene('cliente');
    const order: string[] = [];
    let registering: Promise<unknown> | undefined;
    const slow = new PrivacySubjectsService<unknown>(drizzlePrivacySubjectsStore(http.app.database) as never, undefined, [], [partyConversationsEraser(eraser), async () => {
      registering = register(on.ligada).then(() => { order.push('processo'); });
      await pause(700);
      order.push('apagamento');
      return { resource: 'teste', anonymized: 0 };
    }], eraser);
    const { request } = await slow.open(context, { requesterName: 'Titular', channel: 'email', type: 'anonimizacao', partyId: on.dono });
    await slow.anonymize(context, on.dono, { requestId: request.id, confirm: true });
    await registering;
    expect(order).toEqual(['apagamento', 'processo']);
  });

  it('processo registrado durante o "esquecer" do inquilino espera ele acabar', async () => {
    const on = await scene('cliente');
    const order: string[] = [];
    let registering: Promise<unknown> | undefined;
    const deleteWhere = http.app.aiMemory.deleteWhere.bind(http.app.aiMemory);
    const spy = vi.spyOn(http.app.aiMemory, 'deleteWhere').mockImplementationOnce(async (...input) => {
      registering = register(on.ligada).then(() => { order.push('processo'); });
      await pause(700);
      order.push('apagamento');
      return deleteWhere(...input);
    });
    await RUN['memoria-inquilino'](on);
    await registering;
    spy.mockRestore();
    expect(order).toEqual(['apagamento', 'processo']);
  });

  it('a rotina e o registro de um processo ao mesmo tempo não travam um ao outro', async () => {
    const on = await scene('cliente');
    index.down = true;
    await anonymize(on.dono);
    index.down = false;
    await lawsuit(on.dono);
    const [blocker, registrar] = [0, 1].map(() => new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL }));
    await Promise.all([blocker!.connect(), registrar!.connect()]);
    const lock = 'SELECT 1 FROM public.parties WHERE id = $1 FOR UPDATE';
    try {
      for (const client of [blocker!, registrar!]) { await adminCompanyScope(client, A); await client.query('BEGIN'); }
      await blocker!.query(lock, [on.dono]);
      const registering = registrar!.query(lock, [on.dono])
        .then(() => registrar!.query("INSERT INTO public.privacy_legal_holds (tenant_id, company_id, party_id, reason, created_by, updated_by) VALUES ($1, $2, $3, 'fiscalizacao', 'dona', 'dona')", [...own(), on.dono]))
        .then(() => registrar!.query('COMMIT')).then(() => 'registrado', (error: { code?: string }) => error.code);
      await pause(300);
      const round = eraser.runDue(A, { now: later() });
      await pause(500);
      await blocker!.query('ROLLBACK');
      expect([await registering, await round]).toEqual(['registrado', { done: 0, failed: 0, held: 1 }]);
    } finally {
      await Promise.all([blocker!.end(), registrar!.end()]);
    }
  }, 30_000);
});
