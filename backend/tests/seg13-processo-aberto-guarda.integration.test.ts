import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { AssetService, DrizzleAssetRepository } from '../api/src/assets/index.js';
import { JwtTokenIssuer, hashSessionToken } from '../api/src/auth/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceTitlesService, InMemoryFinanceAttachmentStore, postgresFinanceTitlesBackend } from '../api/src/finance/ledger/titles.service.js';
import { defaultBankAccountId, defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { drizzlePartiesStore } from '../api/src/parties/parties.service.js';
import { PrivacyEraseJobs, PrivacySubjectsService, drizzlePrivacySubjectsStore } from '../api/src/privacy/subject-requests/index.js';
import { conversationErasePorts, sofiaForgetExecutor } from '../api/src/composition/index.js';
import { createJwtAuthConfig } from '../api/src/security/index.js';
import { createServiceOrderModule, postgresServiceOrderBackend } from '../api/src/service-orders/index.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { deleteServiceOrdersOfTenant } from './helpers/guarda-os-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteLegalHolds } from './helpers/legal-hold-cleanup.js';
import { MemoryServiceOrderStorage, serviceOrderContext, syntheticJpeg } from './helpers/service-order-sintetico.js';

import type { TitlesContext } from '../api/src/finance/ledger/titles.service.js';
import type { PrivacyContext } from '../api/src/privacy/subject-requests/index.js';
import type { StorageService } from '../api/src/storage/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * R-SEG-19 no Postgres real: a exclusão que não tem volta, feita no dia a dia (conversa, arquivo da conversa, anexo de título, foto da
 * ordem de serviço), confere antes se há processo aberto ligado à pessoa. Encerrado o processo, a mesma exclusão funciona. Processo de
 * outra pessoa ou de outra empresa não atrapalha. Dados SINTETICOS.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const HELD = { code: 'PRIVACY_LEGAL_HOLD', statusCode: 409 };
const PHONE = '5511988776655';

describeWithDatabase('R-SEG-19: exclusão sem volta espera o processo aberto', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  let database: DatabaseService;
  let A: EstoqueScope;
  let B: EstoqueScope;
  let marina: string;
  let rosa: string;
  let queue: string;

  async function party(scope: EstoqueScope, name: string, phone: string, document: string | null = null): Promise<string> {
    const id = randomUUID();
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, phone, document_kind, document_value, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], $4, $5, $6, $7, 'dona', 'dona', 'dona')`, [id, scope.tenantId, scope.companyId, name, phone, document === null ? null : 'cpf', document]);
    return id;
  }

  async function lawsuit(scope: EstoqueScope, target: { partyId?: string; source?: string; sourceId?: string }): Promise<string> {
    const id = randomUUID();
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.privacy_legal_holds (id, tenant_id, company_id, party_id, source, source_id, reason, created_at, created_by, updated_by)
      VALUES ($1, $2, $3, $4, $5, $6, 'processo_judicial', clock_timestamp(), 'dona', 'dona')`, [id, scope.tenantId, scope.companyId, target.partyId ?? null, target.source ?? null, target.sourceId ?? null]);
    await adminCompanyScope(admin, A);
    return id;
  }
  const endLawsuit = async (id: string) => { await adminCompanyScope(admin, A); await admin.query("UPDATE public.privacy_legal_holds SET released_at = now(), released_by = 'dona' WHERE id = $1", [id]); };

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '4', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    const { scopes } = await createTenantWithCompanies(admin, 'seg13-guarda', 2);
    [A, B] = [scopes[0]!, scopes[1]!];
    await database.withTenantScope(A, (tx) => provisionFinanceDefaults(tx, A));
    marina = await party(A, 'Marina Alves', '(11) 98877-6655');
    rosa = await party(A, 'Rosa Lima', '(11) 97766-5544');
    queue = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query("INSERT INTO public.inbox_queues (id, tenant_id, company_id, name) VALUES ($1, $2, $3, 'Fila')", [queue, A.tenantId, A.companyId]);
    await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, 'tecnico-seg13', 'operator', 'active')", [randomUUID(), A.tenantId, A.companyId]);
    // Processo de outra pessoa e de outra empresa: nenhum dos casos abaixo pode esperar por eles.
    await lawsuit(A, { partyId: rosa });
    await lawsuit(B, { partyId: await party(B, 'Marina Alves', '(11) 98877-6655') });
  }, 120_000);

  afterAll(async () => {
    const holdsLeft = await deleteLegalHolds(admin, [B, A]).then(() => null, (error: unknown) => error);
    await deleteServiceOrdersOfTenant(admin, A.tenantId).catch(() => undefined);
    for (const scope of [B, A]) for (const table of ['privacy_erase_jobs', 'privacy_erase_suspensions', 'privacy_retention_records', 'privacy_subject_requests', 'inbox_messages', 'inbox_conversations', 'inbox_contacts',
      'inbox_queues', 'tenant_assets', 'fin_document_attachments', 'fin_bank_transactions', 'fin_statement_imports', 'workspace_activity_events', 'workspace_records']) {
      await adminCompanyScope(admin, scope);
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id::text = $1`, [scope.tenantId]).catch(() => undefined);
    }
    await cleanupEstoqueTenant(admin, A.tenantId, [A.companyId, B.companyId]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
    expect(holdsLeft, 'a limpeza dos processos falhou').toBeNull();
  }, 120_000);

  /** A dona, pela API, com o banco de verdade. */
  async function office() {
    const http = await buildTestApp({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '4', DATABASE_STATEMENT_TIMEOUT: '10000' },
      { billing: cobrancaComPlano('business', A.tenantId, A.companyId), moduleAccess: new InMemoryWorkspaceModuleAccessService(), parties: { store: drizzlePartiesStore(database) } });
    const deleted: string[] = [];
    const storage = { deleteObject: async (key: string) => { deleted.push(key); } } as unknown as StorageService;
    Object.assign(http.app, { assets: new AssetService(new DrizzleAssetRepository(http.app.database), storage) });
    const owner = PRESET_PROFILES.dono;
    vi.spyOn(http.app.access, 'forRequest').mockResolvedValue({ profileId: 'preset:dono', profileName: owner.name, isOwner: owner.isOwner,
      grants: owner.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
    const id = randomUUID();
    await admin.query("INSERT INTO public.users (id, email, name, status) VALUES ($1, $2, 'Dona', 'active')", [id, `${id}@example.com`]);
    await admin.query("INSERT INTO public.tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'manager', 'active')", [randomUUID(), A.tenantId, id]);
    await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'manager', 'active')", [randomUUID(), A.tenantId, A.companyId, id]);
    const session = await http.sessions.createSession({ userId: id, tenantId: A.tenantId, companyIds: [A.companyId], role: 'manager', metadata: {}, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    const issued = await new JwtTokenIssuer(createJwtAuthConfig(http.config)).issueTokenPair({ session, allowedRoles: ['manager'] });
    if (!issued.success) throw new Error('sessão de teste não criada');
    await http.sessions.markRefreshRotated({ sessionId: session.id, refreshTokenHash: hashSessionToken(issued.tokens.refreshToken), refreshTokenVersion: session.refreshTokenVersion + 1 });
    const send = (method: 'DELETE' | 'PATCH', url: string, payload?: Record<string, unknown>) => http.app.inject({ method, url, headers: { authorization: `Bearer ${issued.tokens.accessToken}` }, ...(payload ? { payload } : {}) });
    return { app: http.app, send, deleted, close: () => http.close() };
  }

  const conversation = async (data: Record<string, unknown>) => {
    const id = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query("INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, 'whatsapp', $4::jsonb, 'sofia', 'sofia')",
      [id, A.tenantId, A.companyId, JSON.stringify({ recordType: 'inbox_thread', provider: 'meta_whatsapp', status: 'open', messages: [{ id: 'm-1', body: 'SINTETICO' }], ...data })]);
    return id;
  };
  const conversationFile = async (phone: string) => {
    const [file, contact, talk, own] = [randomUUID(), randomUUID(), randomUUID(), [A.tenantId, A.companyId]];
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.tenant_assets (id, tenant_id, company_id, purpose, object_key, filename, mime_type, size_bytes, sha256, status, created_by, created_at, completed_at)
      VALUES ($1, $2, $3, 'attachment', $4, 'arquivo.pdf', 'application/pdf', 10, $5, 'ready', 'dona', now(), now())`, [file, ...own, `chave/${file}`, 'a'.repeat(64)]);
    await admin.query("INSERT INTO public.inbox_contacts (id, tenant_id, company_id, channel, external_id, display_name) VALUES ($1, $2, $3, 'meta_whatsapp', $4, 'SINTETICO')", [contact, ...own, phone]);
    await admin.query("INSERT INTO public.inbox_conversations (id, tenant_id, company_id, contact_id, queue_id, channel, provider_conversation_id, customer_name) VALUES ($1, $2, $3, $4, $5, 'meta_whatsapp', $6, 'SINTETICO')", [talk, ...own, contact, queue, phone]);
    await admin.query("INSERT INTO public.inbox_messages (tenant_id, company_id, conversation_id, direction, kind, body, delivery_status, idempotency_key, media_asset_id) VALUES ($1, $2, $3, 'outbound', 'document', 'Segue', 'queued', $4, $5)", [...own, talk, `envio-${file}`, file]);
    return { file, talk };
  };
  const phonesKept = async (hold: string) => (await admin.query("SELECT value FROM public.privacy_legal_hold_links WHERE hold_id = $1 AND kind = 'phone' ORDER BY value", [hold])).rows.map((row) => row.value);

  it('telefone editado no cadastro: a conversa do número antigo e a do novo continuam guardadas até o processo acabar', async () => {
    const [before, during, other] = ['5511933330001', '5511933330002', '5511933330003'];
    const person = await party(A, 'Lia SINTETICO', '(11) 93333-0001');
    const { send, deleted, app, close } = await office();
    try {
      const hold = await lawsuit(A, { partyId: person });
      const threads = [await conversation({ contactWaId: before }), await conversation({ contactWaId: during }), await conversation({ contactWaId: other })];
      const { file, talk } = await conversationFile(before);
      for (const payload of [{ phone: '(11) 93333-0002' }, { contacts: [{ name: 'Recado', phone: '(11) 93333-0003' }] }, { contacts: [] }, { phone: '(11) 93333-0009' }]) {
        const edited = await send('PATCH', `/api/parties/${person}`, payload);
        expect(edited.statusCode, edited.body).toBe(200);
      }
      // O número antigo passou a ser de outra pessoa: a conversa continua sendo de quem tem o processo.
      const heir = await party(A, 'Davi SINTETICO', '(11) 93333-0001');
      for (const thread of threads) expect((await send('DELETE', `/api/whatsapp/${thread}`)).statusCode).toBe(409);
      expect((await send('DELETE', `/api/assets/${file}`)).statusCode).toBe(409);
      expect(deleted).toEqual([]);
      const forget = sofiaForgetExecutor(app);
      Object.assign(app, { aiMemory: { getConfig: () => ({ enabled: true }), deleteWhere: async () => 0 } });
      await expect(forget({ ...A, requestedBy: 'dona', scope: 'conversation', conversationId: talk } as never)).rejects.toMatchObject(HELD);
      await forget({ ...A, requestedBy: 'dona', scope: 'customer', customerId: heir } as never);
      expect((await admin.query('SELECT body FROM public.inbox_messages WHERE conversation_id = $1', [talk])).rows).toEqual([{ body: 'Segue' }]);
      await endLawsuit(hold);
      expect(await phonesKept(hold)).toEqual([]);
      for (const thread of threads) expect((await send('DELETE', `/api/whatsapp/${thread}`)).statusCode).toBe(200);
    } finally { await close(); }
  }, 60_000);

  it('trocar de quem é a conversa espera o processo; ligar uma conversa sem dono, não', async () => {
    const person = await party(A, 'Nina SINTETICO', '(11) 93333-0011');
    const hold = await lawsuit(A, { partyId: person });
    const { send, close } = await office();
    try {
      for (const [links, changes] of [
        [{ contactWaId: '5511933330011' }, [{ contactWaId: '5511900000000' }, { contactWaId: '' }, { contactWaId: null }]],
        [{ customerId: person }, [{ customerId: marina }, { customerId: null }]],
        [{ clientId: person }, [{ clientId: marina }]],
      ] as const) {
        const id = await conversation(links);
        for (const change of changes) {
          const response = await send('PATCH', `/api/whatsapp/${id}`, change);
          expect([response.statusCode, response.body.includes('PRIVACY_LEGAL_HOLD')], `${JSON.stringify(change)} ${response.body}`).toEqual([409, true]);
        }
        expect((await admin.query('SELECT data FROM public.workspace_records WHERE id = $1', [id])).rows[0].data).toMatchObject(links);
      }
      const loose = await conversation({ customer: 'Sem cadastro' });
      expect((await send('PATCH', `/api/whatsapp/${loose}`, { customerId: person })).statusCode).toBe(200);
      expect((await send('PATCH', `/api/whatsapp/${loose}`, { customerId: marina })).statusCode).toBe(409);
      await endLawsuit(hold);
      expect((await send('PATCH', `/api/whatsapp/${loose}`, { customerId: marina })).statusCode).toBe(200);
    } finally { await close(); }
  }, 60_000);

  it('processo registrado enquanto a exclusão corre: ou ela é recusada, ou o processo espera ela acabar', async () => {
    const phone = '5511933330021';
    const person = await party(A, 'Fabio SINTETICO', '(11) 93333-0021');
    const [removed, cleared] = [await conversation({ contactWaId: phone }), await conversation({ contactWaId: phone })];
    const { file } = await conversationFile(phone);
    const service = new PrivacySubjectsService(drizzlePrivacySubjectsStore(database));
    const context: PrivacyContext = { scope: A, actorId: 'dona', authorizeParty: () => undefined, audit: async () => undefined };
    const register = () => service.openLegalHold(context, person, { reason: 'processo_judicial' });
    const release = async () => { await adminCompanyScope(admin, A); await admin.query("UPDATE public.privacy_legal_holds SET released_at = now(), released_by = 'dona' WHERE party_id = $1 AND released_at IS NULL", [person]); };
    const { send, deleted, app, close } = await office();
    try {
      const records = app.workspaceRecords;
      const [remove, update] = [records.delete.bind(records), records.update.bind(records)];
      vi.spyOn(records, 'delete').mockImplementationOnce(async (input) => { await register(); return remove(input); });
      expect((await send('DELETE', `/api/whatsapp/${removed}`)).statusCode).toBe(409);
      await release();
      vi.spyOn(records, 'update').mockImplementationOnce(async (input) => { await register(); return update(input); });
      expect((await send('PATCH', `/api/whatsapp/${cleared}`, { messages: [] })).statusCode).toBe(409);
      await release();
      const order: string[] = [];
      let registering: Promise<unknown> | undefined;
      const erase = app.assets.remove.bind(app.assets);
      vi.spyOn(app.assets, 'remove').mockImplementationOnce(async (input) => {
        registering = register().then(() => { order.push('processo'); });
        await new Promise((resolve) => setTimeout(resolve, 700));
        const done = await erase(input);
        order.push('arquivo');
        return done;
      });
      expect((await send('DELETE', `/api/assets/${file}`)).statusCode).toBe(200);
      await registering;
      expect(order).toEqual(['arquivo', 'processo']);
      expect(deleted).toEqual([`chave/${file}`]);
      await release();
    } finally { await close(); }
  }, 60_000);

  it('excluir documento da empresa espera qualquer processo aberto nela', async () => {
    const { send, app, close } = await office();
    try {
      const id = randomUUID();
      // Documento que não existe responde igual, com ou sem processo aberto.
      expect(await send('DELETE', `/api/documents/${id}/file`)).toMatchObject({ statusCode: 404, body: expect.stringContaining('DOCUMENT_NOT_FOUND') });
      vi.spyOn(app.documents, 'getDocument').mockResolvedValue({ id, createdBy: 'colega' } as never);
      const erase = vi.spyOn(app.documents, 'deleteDocument').mockResolvedValue({ id, filename: 'a.pdf', mimeType: 'application/pdf', sizeBytes: 1, sha256: 'a', status: 'deleted', createdAt: new Date() } as never);
      const hold = await lawsuit(A, { partyId: marina });
      const refused = await send('DELETE', `/api/documents/${id}/file`);
      expect([refused.statusCode, refused.body.includes('PRIVACY_LEGAL_HOLD'), erase.mock.calls.length], refused.body).toEqual([409, true, 0]);
      await endLawsuit(hold);
      // Rosa também tem processo aberto nesta empresa: ele basta.
      expect((await send('DELETE', `/api/documents/${id}/file`)).statusCode).toBe(409);
      await adminCompanyScope(admin, A);
      const others = (await admin.query("UPDATE public.privacy_legal_holds SET released_at = now(), released_by = 'dona' WHERE company_id::text = $1 AND released_at IS NULL RETURNING party_id", [A.companyId])).rows;
      expect((await send('DELETE', `/api/documents/${id}/file`)).statusCode).toBe(200);
      for (const { party_id: partyId } of others) await lawsuit(A, { partyId });
    } finally { await close(); }
  }, 60_000);

  it('trocar o cliente da ordem de serviço espera o processo do cliente atual', async () => {
    const orders = createServiceOrderModule({ backend: postgresServiceOrderBackend(database), storage: new MemoryServiceOrderStorage(), clock: { now: () => new Date() } });
    const ctx = serviceOrderContext(A, 'dona', { ownOnly: false });
    const next = await party(A, 'Caio SINTETICO', '(11) 93333-0031');
    const { order } = await orders.orders.open(ctx, { customerPartyId: marina, technicianMemberId: 'tecnico-seg13', reportedIssue: 'Não liga SINTETICO',
      items: [{ kind: 'servico', description: 'Conserto SINTETICO', qtyMilli: 1000, unitPriceCents: 10000 }] }, `seg13-${randomUUID()}`);
    const hold = await lawsuit(A, { partyId: marina });
    await expect(orders.orders.update(ctx, order.id, { customerPartyId: next }, order.version)).rejects.toMatchObject(HELD);
    await endLawsuit(hold);
    await expect(orders.orders.update(ctx, order.id, { customerPartyId: next }, order.version)).resolves.toBeDefined();
  });

  it('o processo guarda os telefones da pessoa, do cadastro e dos contatos, e some com eles quando acaba', async () => {
    const person = await party(A, 'Otto SINTETICO', '(11) 93333-0041');
    await admin.query("INSERT INTO public.party_contacts (tenant_id, company_id, party_id, name, phone, created_by, updated_by) VALUES ($1, $2, $3, 'Recado', '(11) 93333-0042', 'dona', 'dona')", [A.tenantId, A.companyId, person]);
    const hold = await lawsuit(A, { partyId: person });
    expect(await phonesKept(hold)).toEqual(['5511933330041', '5511933330042']);
    await admin.query("UPDATE public.parties SET mobile = '(11) 93333-0043', phone = NULL WHERE id = $1", [person]);
    expect(await phonesKept(hold)).toEqual(['5511933330041', '5511933330042', '5511933330043']);
    await endLawsuit(hold);
    expect((await admin.query('SELECT 1 FROM public.privacy_legal_hold_links WHERE hold_id = $1', [hold])).rows).toEqual([]);
    // O aplicativo só lê: gravar ou apagar vínculo por fora é recusado.
    await expect(database.withTenantScope(A, (tx) => tx.execute('DELETE FROM public.privacy_legal_hold_links' as never))).rejects.toThrow();
  });

  it('excluir a conversa da Sofia, ou tirar mensagem dela, pela API', async () => {
    const thread = randomUUID();
    const first = { id: 'm-1', body: 'SINTETICO um' };
    await admin.query("INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, 'whatsapp', $4::jsonb, 'sofia', 'sofia')",
      [thread, A.tenantId, A.companyId, JSON.stringify({ recordType: 'inbox_thread', customer: 'Marina Alves', contactWaId: PHONE, provider: 'meta_whatsapp', status: 'open', messages: [first] })]);
    const stored = async () => (await admin.query("SELECT data -> 'messages' AS messages, deleted_at IS NOT NULL AS deleted FROM public.workspace_records WHERE id = $1", [thread])).rows[0];
    const { send, close } = await office();
    try {
      const hold = await lawsuit(A, { partyId: marina });
      for (const response of [await send('DELETE', `/api/whatsapp/${thread}`), await send('PATCH', `/api/whatsapp/${thread}`, { messages: [] }), await send('PATCH', `/api/whatsapp/${thread}`, { messages: [{ ...first, body: 'outro' }] })]) {
        expect(response.statusCode, response.body).toBe(409);
        expect(response.body).toContain('PRIVACY_LEGAL_HOLD');
        expect(response.body).not.toMatch(/processo/iu);
      }
      expect(await stored()).toEqual({ messages: [first], deleted: false });
      // Atender continua possível: mudar a situação ou acrescentar mensagem não tira nada.
      const more = await send('PATCH', `/api/whatsapp/${thread}`, { status: 'closed', messages: [first, { id: 'm-2', body: 'SINTETICO dois' }] });
      expect(more.statusCode, more.body).toBe(200);
      await endLawsuit(hold);
      const done = await send('DELETE', `/api/whatsapp/${thread}`);
      expect(done.statusCode, done.body).toBeLessThan(300);
    } finally { await close(); }
  }, 60_000);

  it('tirar a mensagem ou excluir a conversa da Sofia, pela API, leva o arquivo que o cliente mandou; o processo o segura, e o que falhou fica na fila', async () => {
    const received = async (messageId: string) => {
      const id = randomUUID();
      await adminCompanyScope(admin, A);
      await admin.query(`INSERT INTO public.tenant_assets (id, tenant_id, company_id, purpose, object_key, filename, mime_type, size_bytes, sha256, status, created_by, created_at)
        VALUES ($1, $2, $3, 'attachment', $4, 'rg.png', 'image/png', 1, $5, 'ready', 'sistema:sofia', now())`, [id, A.tenantId, A.companyId, `chave/${id}`, 'a'.repeat(64)]);
      await admin.query("INSERT INTO public.sofia_media_files (id, tenant_id, company_id, provider, message_id, contact_wa_id, created_at, keep_until) VALUES ($1, $2, $3, 'meta_whatsapp', $4, $5, now(), now() + interval '1 day')", [id, A.tenantId, A.companyId, messageId, PHONE]);
      return id;
    };
    const messages = ['m-foto', 'm-audio', 'm-fica'].map((id) => ({ id, body: 'SINTETICO' }));
    const [thread, photo, audio, other] = [await conversation({ contactWaId: PHONE, messages }), await received('m-foto'), await received('m-audio'), await received('m-de-outra')];
    const left = async () => (await admin.query('SELECT id::text AS id FROM public.sofia_media_files WHERE id = ANY ($1::uuid[]) ORDER BY 1', [[photo, audio, other]])).rows.map((row) => row.id);
    const { app, send, deleted, close } = await office();
    const queue = new PrivacyEraseJobs(app.database, conversationErasePorts(app));
    try {
      let hold = await lawsuit(A, { partyId: marina });
      expect((await send('DELETE', `/api/assets/${photo}`)).statusCode).toBe(409);
      await endLawsuit(hold);
      const edited = await send('PATCH', `/api/whatsapp/${thread}`, { messages: messages.slice(1) });
      expect(edited.statusCode, edited.body).toBe(200);
      // O processo que chega entre a edição e a fila também segura.
      hold = await lawsuit(A, { partyId: marina });
      await expect(queue.runWithoutRequest(A)).resolves.toMatchObject({ done: 0, held: 1 });
      expect(deleted).toEqual([]);
      await endLawsuit(hold);
      const remove = vi.spyOn(app.assets, 'remove').mockRejectedValueOnce(new Error('armazenamento fora do ar'));
      await expect(queue.runWithoutRequest(A)).resolves.toMatchObject({ done: 0, failed: 1 });
      expect(await left()).toHaveLength(3);
      remove.mockRestore();
      await expect(queue.runWithoutRequest(A)).resolves.toMatchObject({ done: 1 });
      expect(await left()).toEqual([audio, other].sort());
      const gone = await send('DELETE', `/api/whatsapp/${thread}`);
      expect(gone.statusCode, gone.body).toBeLessThan(300);
      await queue.runWithoutRequest(A);
      expect(await left()).toEqual([other]);
      expect(deleted).toEqual([`chave/${photo}`, `chave/${audio}`]);
    } finally { await close(); }
  }, 60_000);

  it('excluir o arquivo de uma conversa pela API; arquivo solto não espera', async () => {
    const [file, loose, contact, conversation] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const own = [A.tenantId, A.companyId];
    for (const id of [file, loose]) {
      await admin.query(`INSERT INTO public.tenant_assets (id, tenant_id, company_id, purpose, object_key, filename, mime_type, size_bytes, sha256, status, created_by, created_at, completed_at)
        VALUES ($1, $2, $3, 'attachment', $4, 'arquivo.pdf', 'application/pdf', 10, $5, 'ready', 'dona', now(), now())`, [id, ...own, `chave/${id}`, 'a'.repeat(64)]);
    }
    await admin.query("INSERT INTO public.inbox_contacts (id, tenant_id, company_id, channel, external_id, display_name) VALUES ($1, $2, $3, 'meta_whatsapp', $4, 'Marina Alves')", [contact, ...own, PHONE]);
    await admin.query("INSERT INTO public.inbox_conversations (id, tenant_id, company_id, contact_id, queue_id, channel, provider_conversation_id, customer_name) VALUES ($1, $2, $3, $4, $5, 'meta_whatsapp', $6, 'Marina Alves')", [conversation, ...own, contact, queue, PHONE]);
    await admin.query("INSERT INTO public.inbox_messages (tenant_id, company_id, conversation_id, direction, kind, body, delivery_status, idempotency_key, media_asset_id) VALUES ($1, $2, $3, 'outbound', 'document', 'Segue', 'queued', 'envio-seg13', $4)", [...own, conversation, file]);
    const { send, deleted, close } = await office();
    try {
      const hold = await lawsuit(A, { partyId: marina });
      const refused = await send('DELETE', `/api/assets/${file}`);
      expect([refused.statusCode, (refused.json() as { error: { code: string } }).error.code], refused.body).toEqual([409, 'PRIVACY_LEGAL_HOLD']);
      expect(deleted).toEqual([]);
      expect((await send('DELETE', `/api/assets/${loose}`)).statusCode).toBe(200);
      await endLawsuit(hold);
      expect((await send('DELETE', `/api/assets/${file}`)).statusCode).toBe(200);
      expect(deleted).toEqual([`chave/${loose}`, `chave/${file}`]);
    } finally { await close(); }
  }, 60_000);

  it('apagar o anexo de um título: processo da pessoa, do título ou da parcela', async () => {
    const attachments = new InMemoryFinanceAttachmentStore();
    const titles = new FinanceTitlesService({ backend: postgresFinanceTitlesBackend(database), attachments });
    const context: TitlesContext = { scope: A, actorId: 'financeiro', audit: async () => undefined, access: { profileId: 'p', profileName: 'Financeiro', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } } };
    const view = await titles.createDocument(context, { idempotencyKey: `seg13-${randomUUID()}`, direction: 'receber', description: 'Venda SINTETICO', competenceDate: '2026-12-10', partyId: marina,
      allocations: [{ categoryId: defaultCategoryId(A, 'vendas_produtos'), amountCents: 1000 }], installments: { count: 1, firstDueDate: '2027-01-15', every: 'mes' } } as never);
    const file = await titles.addAttachment(context, view.document.id, { fileName: 'nota.pdf', content: Buffer.from('%PDF-1.4\n                                        \n%%EOF') });
    const installment = view.installments[0]!.id;
    for (const target of [{ partyId: marina }, { source: 'fin_document', sourceId: view.document.id }, { source: 'receivable', sourceId: installment }]) {
      const hold = await lawsuit(A, target);
      // Processo pelo documento também guarda os telefones da pessoa dele.
      expect(await phonesKept(hold), JSON.stringify(target)).toEqual(['5511988776655']);
      await expect(titles.deleteAttachment(context, view.document.id, file.id), JSON.stringify(target)).rejects.toMatchObject(HELD);
      await endLawsuit(hold);
    }
    expect((await titles.getAttachment(context, view.document.id, file.id)).content.length).toBeGreaterThan(0);
    await titles.deleteAttachment(context, view.document.id, file.id);
    await expect(titles.getAttachment(context, view.document.id, file.id)).rejects.toMatchObject({ code: 'FINANCE_ATTACHMENT_NOT_FOUND' });
  });

  it('apagar a foto da ordem de serviço', async () => {
    const storage = new MemoryServiceOrderStorage();
    const orders = createServiceOrderModule({ backend: postgresServiceOrderBackend(database), storage, clock: { now: () => new Date() } });
    const ctx = serviceOrderContext(A, 'dona', { ownOnly: false });
    const { order } = await orders.orders.open(ctx, { customerPartyId: marina, technicianMemberId: 'tecnico-seg13', reportedIssue: 'Não liga SINTETICO',
      items: [{ kind: 'servico', description: 'Conserto SINTETICO', qtyMilli: 1000, unitPriceCents: 10000 }] }, `seg13-${randomUUID()}`);
    const { photo: { id } } = await orders.attachments.addPhoto(ctx, order.id, { mimeType: 'image/jpeg', body: syntheticJpeg(order.id) });
    const hold = await lawsuit(A, { partyId: marina });
    await expect(orders.attachments.removePhoto(ctx, order.id, id)).rejects.toMatchObject(HELD);
    expect((await admin.query('SELECT removed_at FROM public.service_order_attachments WHERE id = $1', [id])).rows).toEqual([{ removed_at: null }]);
    await endLawsuit(hold);
    await expect(orders.attachments.removePhoto(ctx, order.id, id)).resolves.toMatchObject({ id });
  });

  it('pedido do titular: processo ligado só à linha do extrato, que nenhum cadastro aponta, também faz esperar', async () => {
    const ana = await party(A, 'Ana SINTETICO', '(11) 96655-4433', '52998224725');
    const [statement, line] = [randomUUID(), randomUUID()];
    const account = defaultBankAccountId(A);
    await admin.query(`INSERT INTO public.fin_statement_imports (id, tenant_id, company_id, bank_account_id, source, file_name, file_sha256, period_from, period_to, total_lines, new_lines, duplicate_lines, created_by)
      VALUES ($1, $2, $3, $4, 'ofx', 'extrato.ofx', $5, '2026-12-01', '2026-12-01', 1, 1, 0, 'dona')`, [statement, A.tenantId, A.companyId, account, 'b'.repeat(64)]);
    await admin.query(`INSERT INTO public.fin_bank_transactions (id, tenant_id, company_id, bank_account_id, import_id, posted_on, amount_cents, description, counterparty_name, counterparty_document, fitid, dedupe_key, created_by)
      VALUES ($1, $2, $3, $4, $5, '2026-12-01', 1000, 'PIX', 'Ana SINTETICO', '52998224725', $6, 'fitid:' || $6, 'dona')`, [line, A.tenantId, A.companyId, account, statement, line]);
    const hold = await lawsuit(A, { source: 'fin_bank_transaction', sourceId: line });
    const context: PrivacyContext = { scope: A, actorId: 'dona', authorizeParty: () => undefined, audit: async () => undefined };
    const service = new PrivacySubjectsService(drizzlePrivacySubjectsStore(database));
    const { request } = await service.open(context, { requesterName: 'Titular', channel: 'email', type: 'anonimizacao', partyId: ana });
    expect(await service.anonymize(context, ana, { requestId: request.id, confirm: true })).toMatchObject({ party: { anonymizedAt: null }, request: { status: 'em_andamento', legalHold: { holds: [{ id: hold }] } } });
    expect((await admin.query('SELECT name FROM public.parties WHERE id = $1', [ana])).rows).toEqual([{ name: 'Ana SINTETICO' }]);
    expect(await service.releaseLegalHold(context, hold)).toMatchObject({ resumed: [{ request: { id: request.id, status: 'concluido' } }] });
  });
});
