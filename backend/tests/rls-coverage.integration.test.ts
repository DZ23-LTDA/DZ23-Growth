import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F0-C4 (R-15): cobertura de RLS e de append-only conferida no banco real,
 * depois de todas as migrações. O teste estático (baseline-schema.test.ts) lê o
 * SQL; este lê o catálogo do Postgres, que é a verdade final.
 *
 * Precisa de RLS_MIGRATION_DATABASE_INTEGRATION_URL (catálogo) e
 * RLS_DATABASE_INTEGRATION_URL (o papel da aplicação, para provar a recusa).
 */
const migrationUrl = process.env.RLS_MIGRATION_DATABASE_INTEGRATION_URL;
const appUrl = process.env.RLS_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['RLS_MIGRATION_DATABASE_INTEGRATION_URL', 'RLS_DATABASE_INTEGRATION_URL']);

const runtimeRoles = ['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'];
const appSchemas = ['public', 'dz23_api', 'dz23_private'];

// Tabela com tenant_id que o papel de execução alcança SEM RLS por tenant.
// Cada exceção precisa de justificativa; a lista hoje é vazia e só cresce com decisão registrada.
const RLS_EXCEPTIONS: Record<string, string> = {};

// Política com USING/WITH CHECK `true` para papel de execução. Cada exceção com justificativa (F0-C4b item 17).
const TRUE_POLICY_EXCEPTIONS: Record<string, string> = {
  'public.webhook_events webhook_events_verifier':
    // F0-B7 (auditoria DeepSeek da C4b): USING true libera todas as linhas, mas só as 7 colunas
    // concedidas (sem payload) — o verificador lê o histórico de eventos por essas colunas.
    'dz23_rotation_verifier lê o histórico de eventos Stripe (todas as linhas) só pelas 7 colunas concedidas por GRANT de coluna, sem payload, para provar a rotação do segredo do webhook; não escreve.',
};

// F0-G (B3): tabelas SEM tenant_id e SEM RLS que um papel de execução alcança. Cada uma com
// justificativa; o papel de execução só LÊ (escrita só pelo migrador).
const GLOBAL_CATALOG_WITHOUT_RLS: Record<string, string> = {
  'public.plans':
    'Catálogo global de planos (código, nome, preços Stripe e limites da D18), igual para todos os clientes e sem dado de inquilino; o app lê para resolver licença e cotas. Escrita só pelo migrador (billing-plans-seed no CMD da imagem); a migração 20261128290000 tirou INSERT/UPDATE/DELETE do dz23_app.',
  'public.plan_features':
    'Recursos de cada plano do catálogo global (chave e limite), sem dado de inquilino; o app lê para checar recurso do plano. Escrita só pelo migrador; a migração 20261128290000 tirou INSERT/UPDATE/DELETE do dz23_app.',
};

// Tabelas de auditoria/evidência: nome casa com o padrão abaixo.
const APPEND_ONLY_PATTERN = /(audit|evidence|attestation|verification|_history)/u;

type TenantTable = {
  qualified: string;
  rls: boolean;
  force: boolean;
  reaching_roles: string[];
  policy_roles: string[][];
};

describeWithDatabase('cobertura de RLS e append-only no banco real (F0-C4)', () => {
  const catalog = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });

  beforeAll(async () => {
    await catalog.connect();
    await app.connect();
  });
  afterAll(async () => {
    await catalog.end();
    await app.end();
  });

  it('toda tabela com tenant_id alcançada por papel de execução tem RLS forçado e política para esse papel', async () => {
    const { rows } = await catalog.query<TenantTable>(`
      SELECT n.nspname || '.' || c.relname AS qualified,
             c.relrowsecurity AS rls,
             c.relforcerowsecurity AS force,
             ARRAY(
               SELECT r FROM unnest($2::text[]) AS r
               WHERE has_table_privilege(r, c.oid, 'SELECT,INSERT,UPDATE,DELETE')
             ) AS reaching_roles,
             ARRAY(
               SELECT ARRAY(SELECT CASE WHEN role_oid = 0 THEN 'public' ELSE pg_get_userbyid(role_oid) END
                            FROM unnest(p.polroles) AS role_oid)::text
               FROM pg_policy p WHERE p.polrelid = c.oid
             ) AS policy_roles
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p')
        AND n.nspname = ANY($1::text[])
        AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
      ORDER BY 1
    `, [appSchemas, runtimeRoles]);

    expect(rows.length).toBeGreaterThan(100);
    const problems: string[] = [];
    for (const table of rows) {
      if (table.reaching_roles.length === 0 || RLS_EXCEPTIONS[table.qualified]) continue;
      if (!table.rls || !table.force) {
        problems.push(`${table.qualified}: RLS ${table.rls ? 'sem FORCE' : 'desligado'}`);
        continue;
      }
      const policyRoles = table.policy_roles.map((roles) => (typeof roles === 'string' ? parseArray(roles) : roles));
      for (const role of table.reaching_roles) {
        if (!policyRoles.some((roles) => roles.includes(role) || roles.includes('public'))) {
          problems.push(`${table.qualified}: nenhuma política para ${role}`);
        }
      }
    }
    expect(problems).toEqual([]);
    for (const [table, reason] of Object.entries(RLS_EXCEPTIONS)) {
      expect(reason.length, table).toBeGreaterThan(20);
    }
  });

  it('nenhuma política libera tudo para a aplicação ou o scheduler', async () => {
    const { rows } = await catalog.query<{ policy: string }>(`
      SELECT schemaname || '.' || tablename || ' ' || policyname AS policy
      FROM pg_policies
      WHERE schemaname = ANY($1::text[])
        AND (roles && ($2::text[] || ARRAY['public'])::name[])
        AND (btrim(coalesce(qual, '')) = 'true' OR btrim(coalesce(with_check, '')) = 'true')
      ORDER BY 1
    `, [appSchemas, runtimeRoles]);
    expect(rows.map((row) => row.policy).filter((policy) => !TRUE_POLICY_EXCEPTIONS[policy])).toEqual([]);
    for (const [policy, reason] of Object.entries(TRUE_POLICY_EXCEPTIONS)) {
      expect(reason.length, policy).toBeGreaterThan(40);
      // F0-B7 (auditoria Qwen da C4b): exceção só vale para política que existe — exceção órfã
      // (política removida ou renomeada) falha em vez de ficar liberando um nome qualquer.
      expect(rows.map((row) => row.policy), policy).toContain(policy);
    }
    // A exceção do verificador vale porque ele não tem SELECT na tabela inteira, só em colunas sem conteúdo.
    const wholeTable = await catalog.query<{ allowed: boolean }>(`SELECT has_table_privilege('dz23_rotation_verifier', 'public.webhook_events', 'SELECT') AS allowed`);
    expect(wholeTable.rows[0]!.allowed).toBe(false);
    const columns = await catalog.query<{ column_name: string }>(`
      SELECT a.attname AS column_name FROM pg_attribute a
      WHERE a.attrelid = 'public.webhook_events'::regclass AND a.attnum > 0 AND NOT a.attisdropped
        AND has_column_privilege('dz23_rotation_verifier', 'public.webhook_events', a.attnum, 'SELECT')
      ORDER BY 1
    `);
    expect(columns.rows.map((row) => row.column_name)).toEqual(['created_at', 'deleted_at', 'event_type', 'payload_hash', 'processed_at', 'status', 'stripe_event_id']);
  });

  it('toda tabela de auditoria/evidência recusa UPDATE, DELETE e TRUNCATE da aplicação', async () => {
    const { rows } = await catalog.query<{ qualified: string; first_column: string; mutable_roles: string[]; guarded: boolean; truncate_guarded: boolean }>(`
      SELECT n.nspname || '.' || c.relname AS qualified,
             (SELECT quote_ident(a.attname) FROM pg_attribute a
              WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum LIMIT 1) AS first_column,
             ARRAY(
               SELECT r FROM unnest($2::text[]) AS r
               WHERE has_table_privilege(r, c.oid, 'UPDATE')
                  OR has_table_privilege(r, c.oid, 'DELETE')
                  OR has_table_privilege(r, c.oid, 'TRUNCATE')
             ) AS mutable_roles,
             EXISTS (
               SELECT 1 FROM pg_trigger t
               WHERE t.tgrelid = c.oid AND NOT t.tgisinternal AND t.tgenabled <> 'D'
                 AND t.tgfoid = 'dz23_private.reject_audit_mutation()'::regprocedure
                 AND (t.tgtype & 1) = 1      -- FOR EACH ROW
                 AND (t.tgtype & 2) = 2      -- BEFORE
                 AND (t.tgtype & 8) = 8      -- DELETE
                 AND (t.tgtype & 16) = 16    -- UPDATE
             ) AS guarded,
             EXISTS (
               SELECT 1 FROM pg_trigger t
               WHERE t.tgrelid = c.oid AND NOT t.tgisinternal AND t.tgenabled <> 'D'
                 AND t.tgfoid = 'dz23_private.reject_audit_mutation()'::regprocedure
                 AND (t.tgtype & 1) = 0      -- FOR EACH STATEMENT
                 AND (t.tgtype & 2) = 2      -- BEFORE
                 AND (t.tgtype & 32) = 32    -- TRUNCATE
             ) AS truncate_guarded
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND n.nspname = ANY($1::text[])
        AND EXISTS (SELECT 1 FROM unnest($2::text[]) AS r WHERE has_table_privilege(r, c.oid, 'SELECT,INSERT'))
      ORDER BY 1
    `, [appSchemas, runtimeRoles]);

    const audit = rows.filter((row) => APPEND_ONLY_PATTERN.test(row.qualified.split('.')[1]!));
    expect(audit.length).toBeGreaterThanOrEqual(25);
    expect(audit.filter((row) => row.mutable_roles.length > 0).map((row) => `${row.qualified} ${row.mutable_roles.join(',')}`)).toEqual([]);
    // F0-C4b item 13: o gatilho é o reject_audit_mutation (não qualquer gatilho) e o de TRUNCATE existe.
    expect(audit.filter((row) => !row.guarded).map((row) => row.qualified)).toEqual([]);
    expect(audit.filter((row) => !row.truncate_guarded).map((row) => row.qualified)).toEqual([]);

    // Prova de comportamento: o papel da aplicação recebe 42501 mesmo sem linha alvo.
    const refusals: string[] = [];
    for (const table of audit) {
      for (const statement of [
        `UPDATE ${table.qualified} SET ${table.first_column} = ${table.first_column} WHERE false`,
        `DELETE FROM ${table.qualified} WHERE false`,
        `TRUNCATE ${table.qualified}`,
      ]) {
        await app.query('BEGIN');
        try {
          await app.query(statement);
          refusals.push(`aceitou: ${statement}`);
        } catch (error) {
          if ((error as { code?: string }).code !== '42501') refusals.push(`${statement}: ${(error as Error).message}`);
        } finally {
          await app.query('ROLLBACK');
        }
      }
    }
    expect(refusals).toEqual([]);
  });

  it('o gatilho append-only recusa UPDATE e DELETE até do dono da tabela', async () => {
    const { rows } = await catalog.query<{ qualified: string }>(`
      SELECT n.nspname || '.' || c.relname AS qualified
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_proc p ON p.oid = t.tgfoid
      WHERE p.proname = 'reject_audit_mutation' AND NOT t.tgisinternal
      ORDER BY 1
    `);
    expect(rows.length).toBeGreaterThanOrEqual(22);

    // Prova de comportamento com linha real, como o dono (migrador), dentro de transação desfeita.
    for (const statement of ['UPDATE public.storage_audit_events SET status = status WHERE id = $1', 'DELETE FROM public.storage_audit_events WHERE id = $1']) {
      await catalog.query('BEGIN');
      try {
        const { rows: inserted } = await catalog.query<{ id: string }>(`
          INSERT INTO public.storage_audit_events (id, tenant_id, company_id, action, status, module)
          VALUES (gen_random_uuid(), 'c4-tenant', 'c4-company', 'upload', 'success', 'documents') RETURNING id`);
        await expect(catalog.query(statement, [inserted[0]!.id])).rejects.toMatchObject({ message: expect.stringContaining('DZ23_AUDIT_APPEND_ONLY') });
      } finally {
        await catalog.query('ROLLBACK');
      }
    }
  });

  it('papéis de execução não herdam nada: sem filiação, sem superusuário, sem BYPASSRLS', async () => {
    // F0-C4b item 6: em tempo de teste, nos dois sentidos (membro de alguém ou alguém membro dele).
    const memberships = await catalog.query<{ member: string; role: string }>(`
      SELECT pg_get_userbyid(m.member) AS member, pg_get_userbyid(m.roleid) AS role
      FROM pg_auth_members m
      WHERE pg_get_userbyid(m.member) = ANY($1::text[]) OR pg_get_userbyid(m.roleid) = ANY($1::text[])
    `, [runtimeRoles]);
    expect(memberships.rows).toEqual([]);
    const flags = await catalog.query<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean; rolinherit: boolean }>(`
      SELECT rolname, rolsuper, rolbypassrls, rolinherit FROM pg_roles WHERE rolname = ANY($1::text[]) ORDER BY rolname
    `, [runtimeRoles]);
    // F0-B7 (auditoria DeepSeek da D8): lista esperada literal, não derivada de runtimeRoles.
    expect(flags.rows.map((role) => role.rolname)).toEqual(['dz23_app', 'dz23_omnichannel_worker', 'dz23_rotation_verifier', 'dz23_scheduler']);
    for (const role of flags.rows) expect(role).toMatchObject({ rolsuper: false, rolbypassrls: false, rolinherit: false });
  });

  it('toda função do esquema da aplicação tem search_path fixo, com valor permitido', async () => {
    // F0-C4b item 19: confere o VALOR, não só a presença: pg_catalog, ou pg_catalog seguido de public.
    const { rows } = await catalog.query<{ fn: string; search_path: string | null }>(`
      SELECT p.oid::regprocedure::text AS fn,
             (SELECT cfg FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) AS cfg WHERE cfg LIKE 'search_path=%') AS search_path
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = ANY($1::text[])
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
      ORDER BY 1
    `, [appSchemas]);
    expect(rows.length).toBeGreaterThan(20);
    const allowed = new Set(['search_path=pg_catalog', 'search_path=pg_catalog, public']);
    expect(rows.filter((row) => !allowed.has(row.search_path ?? '')).map((row) => `${row.fn} ${row.search_path ?? '(sem search_path)'}`)).toEqual([]);
  });

  it('nenhum papel de execução é dono de objeto (tabela, função, esquema, tipo) — F0-C4b item 6', async () => {
    const { rows } = await catalog.query<{ item: string }>(`
      SELECT 'tabela ' || c.oid::regclass::text || ' de ' || pg_get_userbyid(c.relowner) AS item FROM pg_class c WHERE pg_get_userbyid(c.relowner) = ANY($1::text[])
      UNION ALL SELECT 'função ' || p.oid::regprocedure::text || ' de ' || pg_get_userbyid(p.proowner) FROM pg_proc p WHERE pg_get_userbyid(p.proowner) = ANY($1::text[])
      UNION ALL SELECT 'esquema ' || n.nspname || ' de ' || pg_get_userbyid(n.nspowner) FROM pg_namespace n WHERE pg_get_userbyid(n.nspowner) = ANY($1::text[])
      UNION ALL SELECT 'tipo ' || t.oid::regtype::text || ' de ' || pg_get_userbyid(t.typowner) FROM pg_type t WHERE pg_get_userbyid(t.typowner) = ANY($1::text[])
      ORDER BY 1
    `, [runtimeRoles]);
    expect(rows.map((row) => row.item)).toEqual([]);
  });

  it('todo privilégio de comando de papel de execução em tabela com RLS tem política que o cubra — F0-C4b item 13', async () => {
    const { rows } = await catalog.query<{ item: string }>(`
      SELECT n.nspname || '.' || c.relname || ' ' || r.rolname || ' ' || cmd.privilege AS item
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      CROSS JOIN pg_roles r
      CROSS JOIN (VALUES ('SELECT', 'r'::"char"), ('INSERT', 'a'::"char"), ('UPDATE', 'w'::"char"), ('DELETE', 'd'::"char")) AS cmd(privilege, code)
      WHERE c.relkind IN ('r', 'p') AND c.relrowsecurity
        AND n.nspname = ANY($1::text[])
        AND r.rolname = ANY($2::text[])
        AND has_table_privilege(r.oid, c.oid, cmd.privilege)
        AND NOT EXISTS (
          SELECT 1 FROM pg_policy p
          WHERE p.polrelid = c.oid AND p.polcmd IN ('*', cmd.code)
            AND (0::oid = ANY (p.polroles) OR r.oid = ANY (p.polroles))
        )
      ORDER BY 1
    `, [appSchemas, runtimeRoles]);
    expect(rows.map((row) => row.item)).toEqual([]);
  });

  it('catálogo global sem RLS (F0-G B3): justificado, sem tenant_id e só leitura para os papéis de execução', async () => {
    const { rows } = await catalog.query<{ qualified: string; has_tenant: boolean; rls: boolean; writers: string[]; column_writers: string[]; readers: string[] }>(`
      SELECT n.nspname || '.' || c.relname AS qualified,
             EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname IN ('tenant_id', 'company_id') AND NOT a.attisdropped) AS has_tenant,
             c.relrowsecurity AS rls,
             ARRAY(SELECT r FROM unnest($1::text[]) AS r WHERE has_table_privilege(r, c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')) AS writers, -- F0-G2: REFERENCES e TRIGGER também
             ARRAY(SELECT r FROM unnest($1::text[]) AS r WHERE has_any_column_privilege(r, c.oid, 'INSERT,UPDATE,REFERENCES')) AS column_writers, -- F0-G3: GRANT por coluna também
             ARRAY(SELECT r FROM unnest($1::text[]) AS r WHERE has_table_privilege(r, c.oid, 'SELECT')) AS readers
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND n.nspname || '.' || c.relname = ANY($2::text[])
      ORDER BY 1
    `, [runtimeRoles, Object.keys(GLOBAL_CATALOG_WITHOUT_RLS)]);
    expect(rows.map((row) => row.qualified)).toEqual(Object.keys(GLOBAL_CATALOG_WITHOUT_RLS).sort());
    for (const row of rows) {
      expect(GLOBAL_CATALOG_WITHOUT_RLS[row.qualified]?.length, row.qualified).toBeGreaterThan(40);
      expect(row, row.qualified).toMatchObject({ has_tenant: false, rls: false, writers: [], column_writers: [] });
      expect(row.readers, row.qualified).toContain('dz23_app');
    }
    const write = await app.query("UPDATE public.plans SET name = name WHERE code = 'nao-existe'").then(() => ({ code: 'NO_ERROR' }), (error: { code?: string }) => error);
    expect(write).toMatchObject({ code: '42501' });
  });

  it('F0-G3: a 20261128310000 tira GRANT por coluna no catálogo (reaplicada numa transação desfeita no fim)', async () => {
    const migration = readFileSync(new URL('../api/src/database/migration/scripts/20261128310000_f0g3_catalogo_privilegio_coluna.sql', import.meta.url), 'utf8');
    const columnWriters = async () => (await catalog.query<{ writable: boolean }>(
      "SELECT has_any_column_privilege('dz23_app', 'public.plans', 'INSERT,UPDATE,REFERENCES') OR has_any_column_privilege('dz23_app', 'public.plan_features', 'INSERT,UPDATE,REFERENCES') AS writable",
    )).rows[0]!.writable;
    await catalog.query('BEGIN');
    try {
      await catalog.query('GRANT UPDATE (name) ON TABLE public.plans TO dz23_app');
      await catalog.query('GRANT INSERT (feature_key), REFERENCES (plan_id) ON TABLE public.plan_features TO PUBLIC');
      expect(await columnWriters()).toBe(true);
      await catalog.query(migration);
      expect(await columnWriters()).toBe(false);
    } finally {
      await catalog.query('ROLLBACK');
    }
  });
});

function parseArray(value: string): string[] {
  return value.replace(/^\{|\}$/gu, '').split(',').filter(Boolean);
}
