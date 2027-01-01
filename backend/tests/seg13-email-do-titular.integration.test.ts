import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PrivacyEraseJobs, PrivacySubjectsService, drizzlePrivacySubjectsStore, partyConversationsEraser } from '../api/src/privacy/subject-requests/index.js';
import { holdReached, reachItems } from '../api/src/privacy/subject-requests/legal-hold-reach.js';
import { EMAIL_CASES } from './helpers/casos-de-email.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteLegalHolds } from './helpers/legal-hold-cleanup.js';

import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * SEG-13 no Postgres real: a leitura do e-mail no banco (dz23_private.email_keys) dá o mesmo que a do servidor, e o processo aberto guarda os
 * e-mails que a pessoa tem ou teve, como guarda os telefones. Dados SINTETICOS.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

describeWithDatabase('SEG-13: e-mail do titular no PostgreSQL', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  let database: DatabaseService;
  let A: EstoqueScope;

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '2' })));
    A = (await createTenantWithCompanies(admin, 'seg13-email', 1)).scopes[0]!;
  }, 60_000);
  afterAll(async () => {
    await deleteLegalHolds(admin, [A]);
    await adminCompanyScope(admin, A);
    for (const table of ['privacy_erase_suspensions', 'privacy_erase_doubts', 'privacy_erase_jobs', 'privacy_retention_records', 'privacy_subject_requests', 'inbox_messages', 'inbox_conversations', 'inbox_contacts', 'inbox_queues']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [A.tenantId]);
    await cleanupEstoqueTenant(admin, A.tenantId, [A.companyId]);
    await database.shutdown();
    await admin.end();
  }, 60_000);

  async function party(email: string): Promise<string> {
    const id = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, email, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Pessoa SINTETICO', $4, 'dona', 'dona', 'dona')`, [id, A.tenantId, A.companyId, email]);
    return id;
  }
  /** Conversa do chat do site em que a pessoa informou este e-mail. */
  async function conversation(email: string): Promise<string> {
    const [queue, contact, talk] = [randomUUID(), randomUUID(), randomUUID()];
    const own = [A.tenantId, A.companyId];
    await adminCompanyScope(admin, A);
    await admin.query("INSERT INTO public.inbox_queues (id, tenant_id, company_id, name) VALUES ($1, $2, $3, $4)", [queue, ...own, `Fila ${queue}`]);
    await admin.query("INSERT INTO public.inbox_contacts (id, tenant_id, company_id, channel, external_id, display_name, email) VALUES ($1, $2, $3, 'web_chat', $4, 'Visita', $5)", [contact, ...own, `visita-${contact}`, email]);
    await admin.query("INSERT INTO public.inbox_conversations (id, tenant_id, company_id, contact_id, queue_id, channel, provider_conversation_id, customer_name) VALUES ($1, $2, $3, $4, $5, 'web_chat', $6, 'Visita')", [talk, ...own, contact, queue, `visita-${contact}`]);
    return talk;
  }
  const held = (talk: string) => database.withTenantScope(A, async (tx) => (await holdReached(tx, A, await reachItems(tx, A, { conversationIds: [talk], recordIds: [] }))).held);
  const kept = async (hold: string) => {
    await adminCompanyScope(admin, A);
    return (await admin.query("SELECT value FROM public.privacy_legal_hold_links WHERE hold_id = $1 AND kind = 'email' ORDER BY value", [hold])).rows.map((row) => row.value);
  };

  it('a tabela de casos é a mesma do servidor, e a aplicação não chama a função direto', async () => {
    const read = (await admin.query('SELECT t.email, dz23_private.email_keys(t.email) AS keys FROM pg_catalog.unnest($1::text[]) WITH ORDINALITY AS t(email, position) ORDER BY t.position', [EMAIL_CASES.map(([text]) => text)])).rows;
    expect(read.map((row: { email: string; keys: string[] }) => [row.email, row.keys])).toEqual(EMAIL_CASES.map(([text, keys]) => [text, keys]));
    expect((await admin.query('SELECT dz23_private.email_keys(NULL) AS keys')).rows).toEqual([{ keys: [] }]);
    await expect(database.withTenantScope(A, (tx) => tx.execute("SELECT dz23_private.email_keys('ana@x.com')" as never))).rejects.toMatchObject({ cause: { code: '42501' } });
  });

  it('o e-mail trocado com o processo aberto continua guardando a conversa, até o processo acabar', async () => {
    const person = await party('Lia+loja@exemplo.test; lia2@exemplo.test');
    const [first, second, stranger] = [await conversation('lia@exemplo.test'), await conversation('LIA2+x@exemplo.test'), await conversation('outra@exemplo.test')];
    const hold = randomUUID();
    await admin.query(`INSERT INTO public.privacy_legal_holds (id, tenant_id, company_id, party_id, reason, created_at, created_by, updated_by)
      VALUES ($1, $2, $3, $4, 'processo_judicial', clock_timestamp(), 'dona', 'dona')`, [hold, A.tenantId, A.companyId, person]);
    expect(await kept(hold)).toEqual(['lia2@exemplo.test', 'lia@exemplo.test'].sort());
    await admin.query("UPDATE public.parties SET email = 'nova@exemplo.test' WHERE id = $1", [person]);
    await admin.query("INSERT INTO public.party_contacts (tenant_id, company_id, party_id, name, email, created_by, updated_by) VALUES ($1, $2, $3, 'Recado', 'recado@exemplo.test', 'dona', 'dona')", [A.tenantId, A.companyId, person]);
    expect(await kept(hold)).toEqual(['lia2@exemplo.test', 'lia@exemplo.test', 'nova@exemplo.test', 'recado@exemplo.test'].sort());
    expect([await held(first), await held(second), await held(stranger)]).toEqual([true, true, false]);
    await adminCompanyScope(admin, A);
    await admin.query("UPDATE public.privacy_legal_holds SET released_at = now(), released_by = 'dona' WHERE id = $1", [hold]);
    expect(await kept(hold)).toEqual([]);
    expect(await held(first)).toBe(false);
  });

  it('com cem mil cadastros na empresa, a procura por telefone e e-mail responde a tempo', async () => {
    const [big] = (await createTenantWithCompanies(admin, 'seg13-email-muitos', 1)).scopes as [EstoqueScope];
    const quick = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '2', DATABASE_STATEMENT_TIMEOUT: '5000' })));
    try {
      await adminCompanyScope(admin, big);
      await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, email, phone, owner_id, created_by, updated_by)
        SELECT gen_random_uuid(), $1, $2, 'pf', ARRAY['customer'], 'Pessoa SINTETICO', 'pessoa' || n || CASE WHEN n % 10 = 0 THEN '+loja' ELSE '' END || '@exemplo.test', '+55119' || lpad(n::text, 8, '7'), 'dona', 'dona', 'dona'
          FROM generate_series(1, 100000) AS n`, [big.tenantId, big.companyId]);
      const started = Date.now();
      // Sem o limite de tempo, a consulta que lê tudo ainda passaria; com ele, cada consulta tem cinco segundos.
      const { people } = await quick.withTenantScope(big, (tx) => holdReached(tx, big, [{ id: randomUUID(), contact: 'visita', email: 'Pessoa50000+x@exemplo.test', phone: '+5511970000001' }]));
      expect(people).toHaveLength(1);
      // Medida para quem lê o registro da bateria; o que reprova é o limite acima.
      console.info(JSON.stringify({ event: 'seg13_100k_cadastros', ms: Date.now() - started }));
    } finally {
      await quick.shutdown();
      await cleanupEstoqueTenant(admin, big.tenantId, [big.companyId]);
    }
  }, 180_000);

  it('no pedido do titular, a conversa com o apelido do e-mail ou com um de dois e-mails entra na lista do que falta decidir', async () => {
    const person = await party('davi@exemplo.test, trabalho@exemplo.test');
    await conversation('davi+site@exemplo.test');
    await conversation('Trabalho@Exemplo.test');
    const jobs = new PrivacyEraseJobs(database, { memoryEnabled: () => false, forgetMemory: async () => false, removeFile: async () => undefined });
    const service = new PrivacySubjectsService<unknown>(drizzlePrivacySubjectsStore(database) as never, undefined, [], [partyConversationsEraser(jobs)], jobs);
    const context = { scope: A, actorId: 'dona', authorizeParty: () => undefined, audit: async () => undefined };
    const { request } = await service.open(context, { requesterName: 'Titular', channel: 'email', type: 'anonimizacao', partyId: person });
    const result = await service.anonymize(context, person, { requestId: request.id, confirm: true });
    expect(result.request).toMatchObject({ status: 'em_andamento', pendingDoubts: 2 });
  });
});
