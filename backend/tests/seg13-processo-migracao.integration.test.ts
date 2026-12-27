import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, afterEach, expect, it } from 'vitest';

import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * R-SEG-19: as migrações 20261229000210 a 250 rodam como dz23_migrator, que não é superusuário nem ignora RLS. O que elas preenchem e as
 * travas das voltas precisam enxergar as linhas de todas as empresas, com ou sem a política do migrador nas tabelas lidas, ou falhar. Tudo
 * numa transação desfeita no fim. Dados SINTETICOS.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['RLS_MIGRATION_DATABASE_INTEGRATION_URL']);
const NAME = '20261229000250_seg_apagamento_aguarda_processo.sql';
const PENDING = '20261229000240_seg_motivo_da_decisao_na_anonimizacao.sql';
const TEAM = '20261229000230_seg_conversa_da_equipe_com_a_sofia.sql';
const read = (file: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${file}`, import.meta.url), 'utf8');
const TABLES = ['privacy_legal_holds', 'parties', 'party_contacts', 'fin_documents'];

describeWithDatabase('R-SEG-19: a migração vê os processos de todas as empresas', () => {
  const admin = new Client({ connectionString: process.env.RLS_MIGRATION_DATABASE_INTEGRATION_URL });
  const [person, buyer, byPerson, byDocument] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];

  beforeAll(async () => {
    await admin.connect();
    const { rows } = await admin.query('SELECT CURRENT_USER AS role, rolsuper, rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER');
    expect(rows).toEqual([{ role: 'dz23_migrator', rolsuper: false, rolbypassrls: false }]);
  });
  afterAll(async () => { await admin.end(); });
  afterEach(async () => { await admin.query('ROLLBACK'); });

  const down = () => admin.query(read(`down/${NAME}`));
  const up = () => admin.query(read(NAME));
  const withoutPolicies = async () => { for (const table of TABLES) await admin.query(`DROP POLICY ${table}_migrator ON public.${table}`); };
  /** A dona das tabelas confere sem depender das políticas. */
  const links = async () => {
    await admin.query('ALTER TABLE public.privacy_legal_hold_links NO FORCE ROW LEVEL SECURITY');
    const { rows } = await admin.query('SELECT hold_id, kind, value FROM public.privacy_legal_hold_links WHERE hold_id = ANY ($1::uuid[])', [[byPerson, byDocument]]);
    await admin.query('ALTER TABLE public.privacy_legal_hold_links FORCE ROW LEVEL SECURITY');
    return rows.map((row) => `${row.hold_id === byPerson ? 'pessoa' : 'documento'} ${row.kind} ${row.value}`).sort();
  };
  const filled = [`documento party ${buyer}`, 'documento phone 5511900000003', `pessoa party ${person}`, 'pessoa phone 5511900000001', 'pessoa phone 5511900000002'];
  const unforced = async () => (await admin.query("SELECT relname FROM pg_catalog.pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relrowsecurity AND NOT relforcerowsecurity ORDER BY 1")).rows;

  /** O banco como estava antes da migração, com um processo aberto em cada uma de duas empresas; o segundo cita só o documento. */
  beforeEach(async () => {
    await admin.query('BEGIN');
    // Sobra de outro teste no banco não pode fazer a volta recusar.
    await admin.query('DELETE FROM public.privacy_erase_suspensions');
    await admin.query("DELETE FROM public.privacy_legal_hold_links WHERE kind = 'phone'");
    await down();
    const tenant = randomUUID();
    await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, 'T', 'active')", [tenant, `t-${tenant}`]);
    const [first, second] = [randomUUID(), randomUUID()];
    for (const [company, id, phone] of [[first, person, '(11) 90000-0001'], [second, buyer, '(11) 90000-0003']]) {
      await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'E', 'active')", [company, tenant, `e-${company}`]);
      await admin.query("INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, phone, owner_id, created_by, updated_by) VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'SINTETICO', $4, 'd', 'd', 'd')", [id, tenant, company, phone]);
    }
    await admin.query("INSERT INTO public.party_contacts (tenant_id, company_id, party_id, name, phone, created_by, updated_by) VALUES ($1, $2, $3, 'C', '11 90000-0002', 'd', 'd')", [tenant, first, person]);
    const title = randomUUID();
    await admin.query('ALTER TABLE public.fin_documents DISABLE TRIGGER USER');
    await admin.query(`INSERT INTO public.fin_documents (id, tenant_id, company_id, direction, party_id, description, competence_date, origin, total_cents, installments_count, owner_id, created_by)
      VALUES ($1, $2, $3, 'receber', $4, 'SINTETICO', '2026-12-01', 'manual', 1000, 1, 'd', 'd')`, [title, tenant, second, buyer]);
    await admin.query('ALTER TABLE public.fin_documents ENABLE TRIGGER USER');
    const suit = (id: string, company: string, party: string | null, document: string | null) => admin.query(`INSERT INTO public.privacy_legal_holds (id, tenant_id, company_id, party_id, source, source_id, reason, created_by, updated_by)
      VALUES ($1, $2, $3, $4, $5, $6, 'processo_judicial', 'd', 'd')`, [id, tenant, company, party, document === null ? null : 'fin_document', document]);
    await suit(byPerson, first, person, null);
    await suit(byDocument, second, null, title);
  });

  it('com as políticas de hoje: ida, volta e ida preenchem as duas empresas e devolvem o RLS forçado', async () => {
    const before = await unforced();
    await up();
    expect(await links()).toEqual(filled);
    expect(await unforced()).toEqual(before);
    await down();
    expect(await unforced()).toEqual(before);
    await up();
    expect(await links()).toEqual(filled);
    expect((await admin.query('SHOW row_security')).rows).toEqual([{ row_security: 'on' }]);
  });

  it('sem a política do migrador nas tabelas lidas também preenche', async () => {
    await withoutPolicies();
    await up();
    expect(await links()).toEqual(filled);
  });

  it('a volta recusa com telefone que saiu do cadastro, com ou sem a política do migrador', async () => {
    await up();
    await admin.query("UPDATE public.parties SET phone = '(11) 90000-0009' WHERE id = $1", [buyer]);
    for (const step of [async () => undefined, async () => { await admin.query('DROP POLICY privacy_legal_hold_links_migrator ON public.privacy_legal_hold_links'); }]) {
      await step();
      await admin.query('SAVEPOINT antes');
      await expect(down()).rejects.toThrow('DZ23_SEG_PROCESSO_DOWN_COM_TELEFONE');
      await admin.query('ROLLBACK TO SAVEPOINT antes');
    }
  });

  it('conversa da equipe: ida e volta alcançam a tarefa e a fila das duas empresas sem depender de política', async () => {
    await admin.query(read(`down/${PENDING}`));
    await admin.query(read(`down/${TEAM}`));
    const { rows: companies } = await admin.query('SELECT tenant_id, id FROM public.companies WHERE id IN (SELECT company_id::uuid FROM public.privacy_legal_holds WHERE id = ANY ($1::uuid[]))', [[byPerson, byDocument]]);
    expect(companies).toHaveLength(2);
    const [tasks, queue] = [[randomUUID(), randomUUID()], [randomUUID(), randomUUID()]];
    for (const [index, company] of companies.entries()) {
      const message = randomUUID();
      await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data) VALUES ($1, $2, $3, 'tasks', '{"provider":"web_chat","createdByAgent":"sofia","summary":"SINTETICO"}')`, [tasks[index], company.tenant_id, company.id]);
      await admin.query(`INSERT INTO public.sofia_conversation_log (tenant_id, company_id, project, contact_wa_id, direction, message_id, provider) VALUES ($1, $2, 'dz23', '5511999999999', 'in', $3, 'web_chat')`, [company.tenant_id, company.id, message]);
      await admin.query(`INSERT INTO public.sofia_human_queue (id, tenant_id, company_id, project, contact_wa_id, message_id, message_text, reason) VALUES ($1, $2, $3, 'dz23', '5511999999999', $4, 'SINTETICO', 'manual_review')`, [queue[index], company.tenant_id, company.id, message]);
    }
    const kept = async () => {
      for (const table of ['workspace_records', 'sofia_human_queue']) await admin.query(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY`);
      const { rows } = await admin.query(`SELECT (SELECT pg_catalog.count(*)::int FROM public.workspace_records WHERE id = ANY ($1::uuid[]) AND data ? 'summary') AS tasks,
        (SELECT pg_catalog.count(*)::int FROM public.sofia_human_queue WHERE id = ANY ($2::uuid[]) AND message_text IS NOT NULL) AS queue`, [tasks, queue]);
      for (const table of ['workspace_records', 'sofia_human_queue']) await admin.query(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY`);
      return rows[0];
    };
    await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
    await admin.query('DROP POLICY workspace_records_tenant_scope ON public.workspace_records');
    for (const table of ['sofia_human_queue', 'sofia_conversation_log']) await admin.query(`DROP POLICY ${table}_migrator ON public.${table}`);
    const before = await unforced();
    expect(await kept()).toEqual({ tasks: 2, queue: 2 });
    await admin.query(read(TEAM));
    expect(await kept()).toEqual({ tasks: 0, queue: 0 });
    expect(await unforced()).toEqual(before);
    await admin.query('DROP POLICY seg_team_chat_texts_migrator ON dz23_private.seg_team_chat_texts');
    await admin.query(read(`down/${TEAM}`));
    expect(await kept()).toEqual({ tasks: 2, queue: 2 });
    expect(await unforced()).toEqual(before);
  });

  it('as voltas da aprovação sem internet e do apagamento por etapas recusam sem depender de política', async () => {
    const { rows: [scope] } = await admin.query('SELECT tenant_id, company_id FROM public.privacy_legal_holds WHERE id = $1', [byPerson]);
    await admin.query(read(`down/${PENDING}`));
    await admin.query(`INSERT INTO public.privacy_erase_jobs (tenant_id, company_id, memory_pending, created_by) VALUES ($1, $2, true, 'd')`, [scope.tenant_id, scope.company_id]);
    // Só para a semente: a venda aprovada de verdade exigiria terminal, turno e venda.
    await admin.query('ALTER TABLE public.pos_offline_sales DROP CONSTRAINT pos_offline_sales_approval_check');
    await admin.query('ALTER TABLE public.pos_offline_sales DISABLE TRIGGER USER');
    await admin.query(`INSERT INTO public.pos_offline_sales (tenant_id, company_id, device_id, client_sale_id, fingerprint, sold_at, state, reason_code, payload, created_by, approval_state)
      VALUES ($1, $2, $3, $4, $5, pg_catalog.now(), 'recusada', 'SINTETICO', '{}', 'd', 'pendente')`, [scope.tenant_id, scope.company_id, randomUUID(), randomUUID(), 'a'.repeat(64)]);
    await admin.query('ALTER TABLE public.pos_offline_sales ENABLE TRIGGER USER');
    for (const table of ['pos_offline_sales', 'privacy_erase_jobs']) await admin.query(`DROP POLICY ${table}_migrator ON public.${table}`);
    for (const [file, code] of [['20261229000220_seg_apagamento_por_etapas.sql', 'DZ23_SEG_APAGAMENTO_DOWN_COM_PENDENCIA'], ['20261229000210_seg_alcada_da_venda_sem_internet.sql', 'DZ23_SEG_ALCADA_OFFLINE_DOWN_COM_DADOS']]) {
      await admin.query('SAVEPOINT antes');
      await expect(admin.query(read(`down/${file}`))).rejects.toThrow(code);
      await admin.query('ROLLBACK TO SAVEPOINT antes');
    }
  });
});
