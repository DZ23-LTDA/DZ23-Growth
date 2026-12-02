import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PrivacySubjectsService, drizzlePrivacySubjectsStore } from '../api/src/privacy/subject-requests/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { PrivacyContext } from '../api/src/privacy/subject-requests/index.js';

/*
 * F2-FIX10 no Postgres real (banco descartável dz23_f2_fix10): a anonimização do titular (H3) também
 * alcança a cópia ANTIGA da pessoa em workspace_records, que a E3 copiou com o MESMO id e marcou com
 * data.__migratedTo, e que a I3 trancou (gatilho trg_workspace_records_moved_resources: só o migrador
 * grava). Caminho real: registros antigos → f2_sync_legacy_records (E3, como dz23_migrator) →
 * anonimização pelo serviço da H3 (como dz23_app).
 *
 * Prova:
 *   1. nenhuma linha antiga da empresa (contato, oportunidade, orçamento e contrato da pessoa) guarda
 *      nome, documento, e-mail ou telefone dela — nem a busca (search_text) nem o retrato dos eventos
 *      de atividade (workspace_activity_events); a marca __migratedTo continua;
 *   2. TODA oportunidade da pessoa ganha o título genérico, mesmo com nome parcial ("Venda Joaquim");
 *   3. a outra pessoa da empresa e a mesma pessoa na empresa B ficam intactas;
 *   4. o gatilho dos recursos movidos continua recusando gravação do app; a função nova recusa
 *      empresa que não é a da transação e pessoa não anonimizada, e só o app a executa.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-fix10-${randomUUID()}`;
const companyA = `empresa-a-${randomUUID()}`;
const companyB = `empresa-b-${randomUUID()}`;
const scopeA = { tenantId, companyId: companyA };
const scopeB = { tenantId, companyId: companyB };
const creator = 'user-fix10-dono';
const JOAQUIM = randomUUID();
const ROSA = randomUUID();
const JOAQUIM_B = randomUUID();
const DEAL = randomUUID();
const DEAL_ROSA = randomUUID();
const QUOTE = randomUUID();
const CONTRACT = randomUUID();
const CPF = '52998224725';
const CPF_ROSA = '11144477735';
/** Tudo o que identifica o Joaquim (nome, partes do nome, documento com e sem máscara, e-mail e telefone). */
const JOAQUIM_TRACES = /joaquim|52998224725|529\.982\.247-25|988887777|98888-7777/iu;
const OPPORTUNITY_TITLE = 'Oportunidade de titular anonimizado';
const MOVED = ['contacts', 'products', 'deals', 'contracts', 'pos-quotes', 'pos-commission-rules', 'pos-commissions'];

const joaquimContact = {
  name: 'Joaquim da Silva', document: '529.982.247-25', email: 'joaquim@exemplo.test', phone: '(11) 98888-7777', mobile: '11988887777',
  company: 'Mercearia do Joaquim', address: 'Rua do Joaquim, 5', city: 'Campinas', state: 'SP', cep: '13000-000',
  notes: 'Joaquim prefere WhatsApp', tags: ['vip'], type: 'customer', status: 'ativo', lastSeen: 'ontem', skillFields: { apelido: 'Quim Joaquim' },
};

describeWithDatabase('F2-FIX10: anonimização do titular alcança a cópia antiga (workspace_records) no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let service: PrivacySubjectsService<DatabaseTransaction>;
  let at = Date.parse('2026-11-01T12:00:00Z');

  const context = (scope = scopeA): PrivacyContext => ({
    scope,
    actorId: creator,
    authorizeParty: () => undefined,
    audit: async () => undefined,
  });

  async function legacy(companyId: string, resource: string, id: string, data: Record<string, unknown>): Promise<void> {
    at += 60_000;
    await admin.query(
      `INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $6, $7, $7)`,
      [id, tenantId, companyId, resource, JSON.stringify(data), creator, new Date(at).toISOString()],
    );
  }

  async function cleanup(): Promise<void> {
    await admin.query('SET CONSTRAINTS ALL IMMEDIATE').catch(() => undefined);
    for (const table of ['privacy_retention_records', 'privacy_subject_requests', 'crm_opportunities', 'crm_stages', 'crm_pipelines', 'sales_contracts',
      'party_addresses', 'party_contacts', 'parties', 'document_sequences', 'workspace_activity_events', 'workspace_records']) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
    }
  }

  const asApp = <T>(scope: typeof scopeA, statement: ReturnType<typeof sql>) => database.withTenantScope(scope, async (tx) => (await tx.execute(statement)).rows as T[]);

  async function pgError(work: Promise<unknown>): Promise<string | undefined> {
    try {
      await work;
      return undefined;
    } catch (error) {
      let current: unknown = error;
      for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
        const { message } = current as { message?: unknown };
        if (typeof message === 'string' && /(PRIVACY_[A-Z_]+|WORKSPACE_RESOURCE_MOVED)/u.test(message)) return message.match(/(PRIVACY_[A-Z_]+|WORKSPACE_RESOURCE_MOVED)/u)![0];
        current = (current as { cause?: unknown }).cause;
      }
      return (error as Error).message;
    }
  }

  /** Linhas antigas (recursos movidos) da empresa com qualquer rastro do Joaquim — no JSON ou na busca. */
  async function legacyWithTraces(companyId: string): Promise<Array<{ id: string; resource: string }>> {
    const rows = (await admin.query<{ id: string; resource: string; data: unknown; search_text: string | null }>(
      'SELECT id::text AS id, resource, data, search_text FROM public.workspace_records WHERE tenant_id = $1 AND company_id = $2 AND resource = ANY ($3::text[]) ORDER BY resource, id',
      [tenantId, companyId, MOVED],
    )).rows;
    return rows.filter((row) => JOAQUIM_TRACES.test(JSON.stringify(row.data)) || JOAQUIM_TRACES.test(row.search_text ?? '')).map(({ id, resource }) => ({ id, resource }));
  }

  async function activityWithTraces(companyId: string): Promise<number> {
    const rows = (await admin.query<{ snapshot: unknown }>('SELECT snapshot FROM public.workspace_activity_events WHERE tenant_id = $1 AND company_id = $2', [tenantId, companyId])).rows;
    return rows.filter((row) => JOAQUIM_TRACES.test(JSON.stringify(row.snapshot))).length;
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    service = new PrivacySubjectsService(drizzlePrivacySubjectsStore(database), () => new Date('2026-12-10T12:00:00.000Z'));
    await cleanup();

    // Empresa A: o Joaquim (contato, oportunidade, orçamento e contrato) e a Rosa (outra pessoa).
    await legacy(companyA, 'contacts', JOAQUIM, joaquimContact);
    await legacy(companyA, 'contacts', ROSA, { name: 'Rosa Outra Cliente', document: CPF_ROSA, email: 'rosa@exemplo.test', phone: '1133334444' });
    await legacy(companyA, 'deals', DEAL, {
      title: 'Venda Joaquim', company: 'Mercearia do Joaquim', contact: 'Joaquim da Silva', phone: '11988887777', value: 1500, columnId: 'proposal',
      clientId: JOAQUIM, notes: 'ligar para o Joaquim', owner: 'Vendedora Ana', probability: 60, priority: 'Alta', source: 'Indicação',
      events: [{ id: 'e1', type: 'note', message: 'Joaquim pediu desconto', at: '2026-10-01T10:00:00Z' }], checklist: [{ id: 'c1', text: 'Ligar 98888-7777', done: false }],
      customFields: { whats: '11988887777' }, tags: ['joaquim'],
    });
    await legacy(companyA, 'deals', DEAL_ROSA, { title: 'Venda Rosa', contact: 'Rosa Outra Cliente', clientId: ROSA, value: 10, columnId: 'new' });
    // Orçamento com item que não existe no catálogo: não migra (item_ausente), mas a cópia antiga é do Joaquim (clientId).
    await legacy(companyA, 'pos-quotes', QUOTE, {
      number: '7', clientId: JOAQUIM, clientName: 'Joaquim da Silva', vendor: 'Vendedora Ana', status: 'aberto', validUntil: '2026-12-30', discount: 0, total: 10,
      items: [{ productId: randomUUID(), name: 'Arroz', quantity: 1, unitPrice: 10 }], notes: 'entregar na casa do Joaquim',
    });
    await legacy(companyA, 'contracts', CONTRACT, {
      title: 'Contrato Joaquim', clientId: JOAQUIM, clientName: 'Joaquim da Silva', value: 500, startDate: '2026-11-01', status: 'ativo',
      sections: [{ id: 's1', title: 'Partes', content: 'Joaquim da Silva, CPF 529.982.247-25' }], notes: 'Joaquim assinou',
    });
    // Empresa B: a mesma pessoa (mesmos dados), outro cadastro.
    await legacy(companyB, 'contacts', JOAQUIM_B, joaquimContact);

    // E3: cópia para o domínio novo (pessoa, oportunidade e contrato com o MESMO id; marca __migratedTo).
    for (const companyId of [companyA, companyB]) await admin.query('SELECT dz23_private.f2_sync_legacy_records($1, $2)', [tenantId, companyId]);
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('pré-condição: a E3 copiou o Joaquim com o mesmo id e marcou a cópia antiga; o funil tem "Venda Joaquim"', async () => {
    expect((await admin.query('SELECT name, document_value FROM public.parties WHERE id = $1', [JOAQUIM])).rows[0]).toEqual({ name: 'Joaquim da Silva', document_value: CPF });
    expect((await admin.query("SELECT data->'__migratedTo' AS mark FROM public.workspace_records WHERE id = $1", [JOAQUIM])).rows[0]).toEqual({ mark: { table: 'parties', id: JOAQUIM } });
    expect((await admin.query('SELECT title, party_id::text AS party FROM public.crm_opportunities WHERE id = $1', [DEAL])).rows[0]).toEqual({ title: 'Venda Joaquim', party: JOAQUIM });
    expect((await admin.query('SELECT party_id::text AS party FROM public.sales_contracts WHERE id = $1', [CONTRACT])).rows[0]).toEqual({ party: JOAQUIM });
    expect((await legacyWithTraces(companyA)).map((row) => row.resource).sort()).toEqual(['contacts', 'contracts', 'deals', 'pos-quotes']);
    expect(await activityWithTraces(companyA)).toBeGreaterThan(0);
  });

  it('anonimizar o Joaquim limpa a cópia antiga (contato, oportunidade, orçamento, contrato), a busca e o retrato da atividade — e troca o título parcial', async () => {
    const { request } = await service.open(context(), { requesterName: 'Joaquim da Silva', channel: 'email', type: 'anonimizacao', partyId: JOAQUIM });
    const result = await service.anonymize(context(), JOAQUIM, { requestId: request.id, confirm: true });
    const anonymizedName = `Titular anonimizado ${request.protocol}`;
    expect(result.party.name).toBe(anonymizedName);
    expect(result.cleared).toMatchObject({ opportunities: 1, legacyRecords: 4 });

    // 1. Nenhuma linha antiga da empresa A com nome, documento, e-mail ou telefone do Joaquim.
    expect(await legacyWithTraces(companyA)).toEqual([]);
    const contact = (await admin.query<{ data: Record<string, unknown> }>('SELECT data FROM public.workspace_records WHERE id = $1', [JOAQUIM])).rows[0]!.data;
    expect(contact).toMatchObject({ name: anonymizedName, __migratedTo: { table: 'parties', id: JOAQUIM } });
    for (const key of ['document', 'email', 'phone', 'mobile', 'company', 'address', 'cep', 'notes', 'tags', 'skillFields']) expect(contact, key).not.toHaveProperty(key);
    const deal = (await admin.query<{ data: Record<string, unknown> }>('SELECT data FROM public.workspace_records WHERE id = $1', [DEAL])).rows[0]!.data;
    expect(deal).toMatchObject({ title: OPPORTUNITY_TITLE, value: 1500, columnId: 'proposal', clientId: JOAQUIM, __migratedTo: { table: 'crm_opportunities', id: DEAL } });
    const quote = (await admin.query<{ data: Record<string, unknown> }>('SELECT data FROM public.workspace_records WHERE id = $1', [QUOTE])).rows[0]!.data;
    expect(quote).toMatchObject({ number: '7', clientId: JOAQUIM, total: 10 });
    expect(quote).not.toHaveProperty('clientName');
    // A atividade antiga não guarda mais o nome (nem a nova, gerada pela própria limpeza).
    expect(await activityWithTraces(companyA)).toBe(0);

    // F2-FIX11: o contrato que a E3 copiou para o domínio novo (rascunho, sem cobrança) também sai limpo:
    // termos sem nome, seções e CPF; observações ("Contrato antigo: Contrato Joaquim") e busca sem o nome.
    const copied = (await admin.query<{ terms: unknown; notes: string | null; search_text: string | null; status: string }>(
      'SELECT terms, notes, search_text, status FROM public.sales_contracts WHERE id = $1', [CONTRACT])).rows[0]!;
    expect(copied.status).toBe('rascunho');
    expect(JSON.stringify(copied.terms) + (copied.notes ?? '') + (copied.search_text ?? '')).not.toMatch(JOAQUIM_TRACES);
    expect(copied.terms).toMatchObject({ origem: 'workspace:contracts', titulo: 'Contrato de titular anonimizado' });
    expect(copied.notes).toBeNull();
    expect((await admin.query('SELECT count(*)::int AS n FROM public.privacy_retention_records WHERE source_id = $1', [CONTRACT])).rows[0]).toEqual({ n: 0 });

    // 2. Título parcial ("Venda Joaquim") também vira genérico: toda oportunidade da pessoa.
    expect((await admin.query('SELECT title, contact_name, notes FROM public.crm_opportunities WHERE id = $1', [DEAL])).rows[0])
      .toEqual({ title: OPPORTUNITY_TITLE, contact_name: null, notes: null });

    // 3. A Rosa (mesma empresa) e o Joaquim da empresa B ficam como estavam.
    expect((await admin.query("SELECT data->>'name' AS name, data->>'email' AS email FROM public.workspace_records WHERE id = $1", [ROSA])).rows[0])
      .toEqual({ name: 'Rosa Outra Cliente', email: 'rosa@exemplo.test' });
    expect((await admin.query("SELECT data->>'title' AS title FROM public.workspace_records WHERE id = $1", [DEAL_ROSA])).rows[0]).toEqual({ title: 'Venda Rosa' });
    expect((await admin.query('SELECT title FROM public.crm_opportunities WHERE id = $1', [DEAL_ROSA])).rows[0]).toEqual({ title: 'Venda Rosa' });
    expect((await legacyWithTraces(companyB)).map((row) => row.id)).toEqual([JOAQUIM_B]);
    expect(await activityWithTraces(companyB)).toBeGreaterThan(0);

    // Rodar a limpeza de novo (mesma empresa, pessoa já anonimizada) não muda nada.
    const again = await asApp<{ result: { legacyRecords: number; activityEvents: number } }>(scopeA,
      sql`SELECT dz23_private.privacy_purge_party_legacy_records(${tenantId}, ${companyA}, ${JOAQUIM}::uuid) AS result`);
    expect(again[0]!.result).toEqual({ legacyRecords: 0, activityEvents: 0 });
  });

  it('o gatilho dos recursos movidos continua fechado para o app; a função recusa outra empresa e pessoa não anonimizada; só o app a executa', async () => {
    expect(await pgError(asApp(scopeA, sql`UPDATE public.workspace_records SET data = data || '{"name":"x"}'::jsonb WHERE id = ${ROSA}::uuid`))).toBe('WORKSPACE_RESOURCE_MOVED');
    expect(await pgError(asApp(scopeA, sql`SELECT dz23_private.privacy_purge_party_legacy_records(${tenantId}, ${companyA}, ${ROSA}::uuid)`))).toBe('PRIVACY_PARTY_NOT_ANONYMIZED');
    expect(await pgError(asApp(scopeB, sql`SELECT dz23_private.privacy_purge_party_legacy_records(${tenantId}, ${companyA}, ${JOAQUIM}::uuid)`))).toBe('PRIVACY_PURGE_SCOPE_MISMATCH');
    expect((await admin.query("SELECT data->>'name' AS name FROM public.workspace_records WHERE id = $1", [ROSA])).rows[0]).toEqual({ name: 'Rosa Outra Cliente' });
    const grants = (await admin.query(`
      SELECT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.privacy_purge_party_legacy_records(text, text, uuid)', 'EXECUTE') AS app,
             pg_catalog.has_function_privilege('dz23_scheduler', 'dz23_private.privacy_purge_party_legacy_records(text, text, uuid)', 'EXECUTE') AS scheduler,
             pg_catalog.has_function_privilege('dz23_omnichannel_worker', 'dz23_private.privacy_purge_party_legacy_records(text, text, uuid)', 'EXECUTE') AS worker`)).rows[0];
    expect(grants).toEqual({ app: true, scheduler: false, worker: false });
  });
});
