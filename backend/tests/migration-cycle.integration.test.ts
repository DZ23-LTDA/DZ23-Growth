import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { MigrationEngine, type MigrationDatabaseClient } from '../api/src/database/migration/migration.engine.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F3-DOWNS (GOAL V3.2 §5 item 12 e §20): ciclo up → down → up de TODAS as migrações no Postgres real.
 *
 * Precisa de um banco VAZIO e só dele (MIGRATION_CYCLE_DATABASE_URL, papel de login que entra como
 * dz23_migrator; no local: dz23_f3_downs no dz23-v1-db, criado por evidencias/F03/DOWNS/criar-banco.sh).
 * Banco que já tem schema_migrations é recusado (o teste nunca desfaz migração de banco de verdade).
 *
 *   1. aplica as migrações uma a uma, como o motor (uma transação cada, linha no ledger), e guarda o
 *      retrato do catálogo depois de cada uma;
 *   2. linha de base e C4: o down recusa (DZ23_F0_DOWN_IRREVERSIBLE) e nada muda;
 *   3. roda os down em ordem reversa até a C4 (cada um numa transação, com a chave
 *      dz23.allow_weaker_security_down dos downs que reabrem brecha), apaga a linha do ledger, e
 *      confere que o catálogo volta EXATAMENTE ao retrato de antes da up correspondente;
 *   4. reaplica com o MigrationEngine do projeto e confere o retrato final igual ao primeiro;
 *   5. com dado, os downs da F0 que recusam recusam mesmo, sem efeito (transação desfeita), inclusive em
 *      tabela com FORCE RLS sem política que mostre a linha ao migrador; e os downs que reabrem brecha
 *      recusam sem a chave.
 *
 * Retrato = esquemas, tabelas/visões/sequências (dono, RLS, ACL), colunas (tipo, nulo, padrão, ACL),
 * restrições, índices, gatilhos, políticas, funções (assinatura, retorno, dono, definer, config, ACL e
 * hash do corpo sem comentário de linha e com espaço normalizado), tipos, extensões, privilégios padrão, comentários e a contagem de linhas de
 * cada tabela (fora o ledger). O banco é vazio: os downs que recusam com dado não recusam aqui.
 */
const migrationUrl = process.env.MIGRATION_CYCLE_DATABASE_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['MIGRATION_CYCLE_DATABASE_URL']);

const scriptsDirUrl = new URL('../api/src/database/migration/scripts/', import.meta.url);
const scriptsDir = fileURLToPath(scriptsDirUrl);
const ups = readdirSync(scriptsDirUrl, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
  .map((entry) => entry.name)
  .sort();
const readUp = (name: string) => readFileSync(new URL(name, scriptsDirUrl), 'utf8');
const readDown = (name: string) => readFileSync(new URL(`down/${name}`, scriptsDirUrl), 'utf8');
// O motor grava o sha256 do texto com \r\n trocado por \n.
const checksum = (sql: string) => createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex');

const IRREVERSIBLE = ['20261128100000_baseline_dz23_v1.sql', '20261128110000_rls_e_auditoria_completos.sql'];
const STEP_TIMEOUT = 30 * 60 * 1000;
// Sobras conhecidas e documentadas no próprio down: objeto do retrato → migração cujo down o deixa.
// F1-G1: pg_trgm e unaccent ficam no down (podem ter outros usos); a up usa CREATE EXTENSION IF NOT EXISTS,
// então a subida seguinte não muda nada e o retrato final continua igual ao primeiro.
const KNOWN_LEFTOVERS: Record<string, string> = {
  'extension:pg_trgm': '20261201140000_workspace_search.sql',
  'extension:unaccent': '20261201140000_workspace_search.sql',
};

type Snapshot = Map<string, string>;
type PgError = { message?: string };

// Cada consulta devolve (k, v): k identifica o objeto, v descreve o que importa nele.
const USER_SCHEMAS = `n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'`;
// ACL legível; '{}' e NULL viram '' (aclexplode recusa vetor vazio).
const acl = (expression: string) => `CASE WHEN (${expression}) IS NULL OR pg_catalog.cardinality(${expression}) = 0 THEN '' ELSE (
  SELECT pg_catalog.string_agg(pg_catalog.format('%s>%s:%s%s', x.grantor::regrole, CASE x.grantee WHEN 0 THEN 'PUBLIC' ELSE x.grantee::regrole::text END,
    x.privilege_type, CASE WHEN x.is_grantable THEN '*' ELSE '' END), ',' ORDER BY 1)
  FROM pg_catalog.aclexplode(${expression}) x) END`;
const SNAPSHOT_QUERIES: Record<string, string> = {
  schema: `
    SELECT n.nspname AS k, pg_catalog.pg_get_userbyid(n.nspowner) || ' acl=' || ${acl(`COALESCE(n.nspacl, pg_catalog.acldefault('n', n.nspowner))`)} AS v
    FROM pg_catalog.pg_namespace n WHERE ${USER_SCHEMAS}`,
  relation: `
    SELECT n.nspname || '.' || c.relname AS k,
      c.relkind::text || ' owner=' || pg_catalog.pg_get_userbyid(c.relowner) || ' rls=' || c.relrowsecurity || '/' || c.relforcerowsecurity
      || ' opts=' || COALESCE(c.reloptions::text, '') || ' persist=' || c.relpersistence::text
      || ' acl=' || ${acl(`COALESCE(c.relacl, pg_catalog.acldefault(CASE WHEN c.relkind = 'S' THEN 's' ELSE 'r' END::"char", c.relowner))`)}
      || CASE WHEN c.relkind IN ('v', 'm') THEN ' def=' || pg_catalog.md5(pg_catalog.pg_get_viewdef(c.oid)) ELSE '' END
      || ' comment=' || COALESCE(pg_catalog.obj_description(c.oid, 'pg_class'), '') AS v
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE ${USER_SCHEMAS} AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')`,
  column: `
    SELECT n.nspname || '.' || c.relname || '.' || a.attname AS k,
      pg_catalog.format_type(a.atttypid, a.atttypmod) || ' notnull=' || a.attnotnull
      || ' default=' || COALESCE(pg_catalog.pg_get_expr(d.adbin, d.adrelid), '') || ' identity=' || a.attidentity::text || ' generated=' || a.attgenerated::text
      || ' collation=' || COALESCE((SELECT co.collname FROM pg_catalog.pg_collation co WHERE co.oid = a.attcollation AND a.attcollation <> 100), '')
      || ' acl=' || ${acl(`a.attacl`)}
      || ' comment=' || COALESCE(pg_catalog.col_description(c.oid, a.attnum), '') AS v
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE ${USER_SCHEMAS} AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND a.attnum > 0 AND NOT a.attisdropped`,
  constraint: `
    SELECT n.nspname || '.' || COALESCE(c.relname, t.typname) || '.' || con.conname AS k,
      con.contype::text || ' ' || pg_catalog.pg_get_constraintdef(con.oid) || ' deferrable=' || con.condeferrable || '/' || con.condeferred
      || ' valid=' || con.convalidated AS v
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_namespace n ON n.oid = con.connamespace
    LEFT JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
    LEFT JOIN pg_catalog.pg_type t ON t.oid = con.contypid
    WHERE ${USER_SCHEMAS}`,
  index: `
    SELECT n.nspname || '.' || c.relname AS k, pg_catalog.pg_get_indexdef(c.oid) AS v
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE ${USER_SCHEMAS} AND c.relkind IN ('i', 'I')`,
  trigger: `
    SELECT n.nspname || '.' || c.relname || '.' || tg.tgname AS k, pg_catalog.pg_get_triggerdef(tg.oid) || ' enabled=' || tg.tgenabled::text AS v
    FROM pg_catalog.pg_trigger tg
    JOIN pg_catalog.pg_class c ON c.oid = tg.tgrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE ${USER_SCHEMAS} AND NOT tg.tgisinternal`,
  policy: `
    SELECT n.nspname || '.' || c.relname || '.' || p.polname AS k,
      p.polcmd::text || ' permissive=' || p.polpermissive
      || ' roles=' || (SELECT pg_catalog.string_agg(CASE r WHEN 0 THEN 'PUBLIC' ELSE r::regrole::text END, ',' ORDER BY 1) FROM pg_catalog.unnest(p.polroles) r)
      || ' using=' || COALESCE(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '')
      || ' check=' || COALESCE(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), '') AS v
    FROM pg_catalog.pg_policy p
    JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace`,
  function: `
    SELECT p.oid::regprocedure::text AS k,
      p.prokind::text || ' returns=' || pg_catalog.pg_get_function_result(p.oid) || ' args=' || pg_catalog.pg_get_function_arguments(p.oid)
      || ' owner=' || pg_catalog.pg_get_userbyid(p.proowner) || ' definer=' || p.prosecdef || ' volatile=' || p.provolatile::text
      || ' strict=' || p.proisstrict || ' leakproof=' || p.proleakproof || ' parallel=' || p.proparallel::text || ' lang=' || l.lanname
      || ' config=' || COALESCE(p.proconfig::text, '')
      -- Corpo sem comentário de linha e com espaço normalizado (CR incluído): comentário não muda comportamento.
      || ' body=' || pg_catalog.md5(pg_catalog.btrim(pg_catalog.regexp_replace(
        pg_catalog.regexp_replace(COALESCE(p.prosrc, ''), '--[^\\n]*', '', 'g'), '\\s+', ' ', 'g')))
      || ' acl=' || ${acl(`COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))`)}
      || ' comment=' || COALESCE(pg_catalog.obj_description(p.oid, 'pg_proc'), '') AS v
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_catalog.pg_language l ON l.oid = p.prolang
    WHERE ${USER_SCHEMAS}
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend dep WHERE dep.classid = 'pg_catalog.pg_proc'::regclass AND dep.objid = p.oid AND dep.deptype = 'e')`,
  type: `
    SELECT n.nspname || '.' || t.typname AS k,
      t.typtype::text || ' owner=' || pg_catalog.pg_get_userbyid(t.typowner)
      || ' labels=' || COALESCE((SELECT pg_catalog.string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) FROM pg_catalog.pg_enum e WHERE e.enumtypid = t.oid), '')
      || ' base=' || CASE WHEN t.typtype = 'd' THEN pg_catalog.format_type(t.typbasetype, t.typtypmod) ELSE '' END AS v
    FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
    WHERE ${USER_SCHEMAS} AND t.typtype IN ('e', 'd', 'c', 'r')
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.oid = t.typrelid AND c.relkind <> 'c')`,
  extension: `
    SELECT e.extname AS k, e.extversion || ' schema=' || n.nspname AS v
    FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace`,
  defaultAcl: `
    SELECT pg_catalog.pg_get_userbyid(d.defaclrole) || '/' || COALESCE(n.nspname, '*') || '/' || d.defaclobjtype::text AS k,
      ${acl('d.defaclacl')} AS v
    FROM pg_catalog.pg_default_acl d LEFT JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace`,
  sequence: `
    SELECT n.nspname || '.' || c.relname AS k,
      s.seqtypid::regtype || ' ' || s.seqstart || '/' || s.seqincrement || '/' || s.seqmin || '/' || s.seqmax || '/' || s.seqcycle
      || ' owned=' || COALESCE((SELECT dc.relname || '.' || da.attname FROM pg_catalog.pg_depend dep
        JOIN pg_catalog.pg_class dc ON dc.oid = dep.refobjid JOIN pg_catalog.pg_attribute da ON da.attrelid = dep.refobjid AND da.attnum = dep.refobjsubid
        WHERE dep.classid = 'pg_catalog.pg_class'::regclass AND dep.objid = c.oid AND dep.deptype IN ('a', 'i') LIMIT 1), '') AS v
    FROM pg_catalog.pg_sequence s JOIN pg_catalog.pg_class c ON c.oid = s.seqrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace`,
};

describeWithDatabase('F3-DOWNS: ciclo up → down → up de todas as migrações (banco vazio dedicado)', () => {
  const client = new Client({ connectionString: migrationUrl });
  const engineClient: MigrationDatabaseClient = {
    query: async <Row = Record<string, unknown>>(sql: string, params: unknown[] = []) => {
      const result = await client.query(sql, params);
      return { rows: result.rows as Row[] };
    },
  };
  const engineOptions = {
    client: engineClient,
    migrationsDirectory: scriptsDir,
    applicationRole: 'dz23_app',
    schedulerRole: 'dz23_scheduler',
    rotationVerifierRole: 'dz23_rotation_verifier',
  };
  // Retrato do catálogo depois de cada up (mesmo índice de `ups`).
  const afterUp: Snapshot[] = [];

  async function snapshot(): Promise<Snapshot> {
    const result: Snapshot = new Map();
    for (const [kind, sql] of Object.entries(SNAPSHOT_QUERIES)) {
      const { rows } = await client.query<{ k: string; v: string }>(sql).catch((error: PgError) => {
        throw new Error(`retrato ${kind}: ${error.message ?? String(error)}`);
      });
      for (const row of rows) {
        const key = `${kind}:${row.k}`;
        if (result.has(key)) throw new Error(`chave repetida no retrato: ${key}`);
        result.set(key, row.v);
      }
    }
    // Contagem de linhas de cada tabela (o ledger muda a cada passo e fica de fora).
    const { rows: tables } = await client.query<{ name: string }>(`
      SELECT pg_catalog.format('%I.%I', n.nspname, c.relname) AS name
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE ${USER_SCHEMAS} AND c.relkind IN ('r', 'p') AND NOT (n.nspname = 'public' AND c.relname = 'schema_migrations')
        AND pg_catalog.has_table_privilege(c.oid, 'SELECT')
      ORDER BY 1`);
    if (tables.length > 0) {
      const union = tables.map((table, index) => `SELECT ${index} AS i, pg_catalog.count(*)::bigint AS n FROM ${table.name}`).join(' UNION ALL ');
      const { rows } = await client.query<{ i: number; n: string }>(union);
      for (const row of rows) result.set(`rows:${tables[row.i]!.name}`, String(row.n));
    }
    return result;
  }

  function diff(expected: Snapshot, actual: Snapshot, allowedExtra: ReadonlySet<string> = new Set(), limit = 60): string[] {
    const lines: string[] = [];
    for (const [key, value] of expected) {
      if (!actual.has(key)) lines.push(`- falta   ${key}: ${value}`);
      else if (actual.get(key) !== value) lines.push(`~ mudou   ${key}:\n      antes: ${value}\n      agora: ${actual.get(key)}`);
    }
    for (const [key, value] of actual) if (!expected.has(key) && !allowedExtra.has(key)) lines.push(`+ sobra   ${key}: ${value}`);
    return lines.length > limit ? [...lines.slice(0, limit), `... e mais ${lines.length - limit}`] : lines;
  }

  async function runDown(name: string): Promise<void> {
    await client.query('BEGIN');
    try {
      await client.query("SELECT pg_catalog.set_config('dz23.allow_weaker_security_down', 'on', true)");
      await client.query(readDown(name));
      await client.query('DELETE FROM public.schema_migrations WHERE filename = $1', [name]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw new Error(`down/${name} falhou: ${(error as PgError).message ?? String(error)}`, { cause: error });
    }
  }

  /** Roda `work` numa transação SEMPRE desfeita; devolve a mensagem do erro, ou null. */
  async function errorInRolledBackTransaction(work: () => Promise<void>): Promise<string | null> {
    await client.query('BEGIN');
    try {
      await work();
      return null;
    } catch (error) {
      return (error as PgError).message ?? String(error);
    } finally {
      await client.query('ROLLBACK');
    }
  }

  beforeAll(async () => {
    await client.connect();
    const { rows } = await client.query<{ used: boolean; role: string }>(
      "SELECT pg_catalog.to_regclass('public.schema_migrations') IS NOT NULL AS used, current_user AS role",
    );
    if (rows[0]!.used) {
      throw new Error('MIGRATION_CYCLE_DATABASE_NOT_EMPTY: o ciclo só roda num banco vazio dedicado (recrie com criar-banco.sh).');
    }
    if (rows[0]!.role !== 'dz23_migrator') throw new Error(`MIGRATION_CYCLE_ROLE: ${rows[0]!.role} (esperado dz23_migrator)`);
    await client.query("SELECT pg_catalog.set_config('dz23.app_role', 'dz23_app', false)");
    await client.query("SELECT pg_catalog.set_config('dz23.scheduler_role', 'dz23_scheduler', false)");
    await client.query("SELECT pg_catalog.set_config('dz23.rotation_verifier_role', 'dz23_rotation_verifier', false)");
  });

  afterAll(async () => {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end();
  });

  it('1. sobe as migrações uma a uma, como o motor, e o motor confirma que nada ficou pendente', async () => {
    await new MigrationEngine(engineOptions).listApplied(); // cria o ledger com o SQL do próprio motor
    for (const name of ups) {
      const sql = readUp(name);
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query(
          "INSERT INTO schema_migrations (filename, checksum, execution_time_ms, status, error) VALUES ($1, $2, 0, 'applied', NULL)",
          [name, checksum(sql)],
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw new Error(`up ${name} falhou: ${(error as PgError).message ?? String(error)}`, { cause: error });
      }
      afterUp.push(await snapshot());
    }
    const status = await new MigrationEngine(engineOptions).status();
    expect(status.error).toBeUndefined();
    expect(status.pending).toBe(0);
    expect(status.applied).toBe(ups.length);
  }, STEP_TIMEOUT);

  it('2. linha de base e C4: o down recusa (irreversível por desenho) e nada muda', async () => {
    expect(afterUp).toHaveLength(ups.length);
    for (const name of IRREVERSIBLE) {
      const message = await errorInRolledBackTransaction(async () => {
        await client.query("SELECT pg_catalog.set_config('dz23.allow_weaker_security_down', 'on', true)");
        await client.query(readDown(name));
      });
      expect(message, name).toMatch(/^DZ23_F0_DOWN_IRREVERSIBLE:/u);
    }
    expect(diff(afterUp.at(-1)!, await snapshot())).toEqual([]);
  }, STEP_TIMEOUT);

  it('3. desce em ordem reversa até a C4 e cada down volta o catálogo ao retrato de antes da sua up', async () => {
    expect(afterUp).toHaveLength(ups.length);
    // Segue depois de uma diferença (mostra todas de uma vez); para se um down falhar.
    const notRestored: string[] = [];
    for (let index = ups.length - 1; index >= IRREVERSIBLE.length; index -= 1) {
      const name = ups[index]!;
      await runDown(name);
      const allowed = new Set(Object.entries(KNOWN_LEFTOVERS).filter(([, origin]) => ups.indexOf(origin) >= index).map(([key]) => key));
      const differences = diff(afterUp[index - 1]!, await snapshot(), allowed);
      if (differences.length > 0) notRestored.push(`down/${name} não voltou ao estado de antes da up:\n${differences.join('\n')}`);
    }
    expect(notRestored, notRestored.join('\n\n')).toEqual([]);
    const { rows } = await client.query<{ filename: string }>('SELECT filename FROM schema_migrations ORDER BY filename');
    expect(rows.map((row) => row.filename)).toEqual(IRREVERSIBLE);
  }, STEP_TIMEOUT);

  it('4. sobe de novo com o MigrationEngine do projeto e o catálogo final é igual ao da primeira subida', async () => {
    const result = await new MigrationEngine(engineOptions).run();
    const failed = (result.results ?? []).filter((item) => item.status === 'failed');
    expect(failed, JSON.stringify(failed)).toEqual([]);
    expect(result.error).toBeUndefined();
    expect(result.pending).toBe(0);
    expect(result.applied).toBe(ups.length - IRREVERSIBLE.length);
    const differences = diff(afterUp.at(-1)!, await snapshot());
    expect(differences, differences.join('\n')).toEqual([]);
  }, STEP_TIMEOUT);

  // 5. Com dado, os downs da F0 que recusam recusam mesmo. A linha entra com FORCE RLS ligado e sem política
  // que a mostre ao migrador (inbox_messages não tem), então a conferência do down não pode depender de RLS.
  // `message`: o texto exato da recusa quando não é o padrão da F0 (DZ23_F0_DOWN_HAS_ROWS:<reason>).
  type RefusalCase = { down: string; reason: string; table: string; columns: Record<string, string>; object: string; message?: string };
  const at = "pg_catalog.now()";
  const lease = { lease_owner: "'teste'", lease_token: `'${randomUUID()}'`, lease_expires_at: `${at} + interval '1 hour'` };
  const outbox = (effect: string, status: string, extra: Record<string, string> = {}) => ({
    tenant_id: "'t-ciclo'", company_id: "'c-ciclo'", message_id: `'${randomUUID()}'`, correlation_id: `'${randomUUID()}'`,
    effect: `'${effect}'`, status: `'${status}'`, ...(status === 'processing' ? lease : {}), ...extra,
  });
  const message = (extra: Record<string, string> = {}) => ({
    tenant_id: "'t-ciclo'", company_id: "'c-ciclo'", conversation_id: `'${randomUUID()}'`, direction: "'outbound'",
    idempotency_key: `'${randomUUID()}'`, ...extra,
  });
  const resendOriginal = randomUUID();
  const webhook = (extra: Record<string, string>) => ({
    id: `'${randomUUID()}'`, stripe_event_id: `'evt_${randomUUID()}'`, event_type: "'customer.subscription.updated'",
    status: "'received'", payload_hash: "'hash'", ...extra,
  });
  const tombstone = (status: string) => ({ stripe_subscription_id: `'sub_${randomUUID()}'`, status: `'${status}'`, stripe_event_id: "'evt_x'" });
  const REFUSALS: RefusalCase[] = [
    { down: '20261128130000_omnichannel_worker_role.sql', reason: 'fila do worker em andamento', table: 'public.inbox_channel_outbox',
      columns: outbox('inbound_received', 'processing'), object: "pg_catalog.to_regprocedure('public.claim_omnichannel_outbox(integer, integer)')" },
    // F3-FIX8 (D): item recebido ainda na fila (pending) ficaria órfão sem as funções do worker.
    { down: '20261128130000_omnichannel_worker_role.sql', reason: 'fila do worker com item pendente', table: 'public.inbox_channel_outbox',
      columns: outbox('inbound_received', 'pending'), object: "pg_catalog.to_regprocedure('public.claim_omnichannel_outbox(integer, integer)')" },
    // F3-FIX8 (D): envio ainda na fila (pending, sem marca de envio) ficaria órfão sem as funções de envio do worker.
    { down: '20261128140000_omnichannel_outbound_dispatch.sql', reason: 'envio pendente na fila', table: 'public.inbox_channel_outbox',
      columns: outbox('outbound_send', 'pending'), object: "pg_catalog.to_regprocedure('public.begin_omnichannel_outbox_dispatch(uuid, uuid)')" },
    { down: '20261128140000_omnichannel_outbound_dispatch.sql', reason: 'marca de envio na fila', table: 'public.inbox_channel_outbox',
      columns: outbox('outbound_send', 'completed', { provider_message_id: "'wamid.1'" }), object: "pg_catalog.to_regprocedure('public.begin_omnichannel_outbox_dispatch(uuid, uuid)')" },
    { down: '20261128140000_omnichannel_outbound_dispatch.sql', reason: 'envio em andamento', table: 'public.inbox_channel_outbox',
      columns: outbox('outbound_send', 'processing'), object: "pg_catalog.to_regprocedure('public.begin_omnichannel_outbox_dispatch(uuid, uuid)')" },
    { down: '20261128160000_omnichannel_dispatch_at_most_once.sql', reason: 'mensagem com envio incerto', table: 'public.inbox_messages',
      columns: message({ delivery_status: "'uncertain'" }), object: "pg_catalog.to_regprocedure('public.release_omnichannel_outbox_dispatch(uuid, uuid)')" },
    { down: '20261128160000_omnichannel_dispatch_at_most_once.sql', reason: 'envio iniciado sem resultado', table: 'public.inbox_channel_outbox',
      columns: outbox('outbound_send', 'pending', { dispatch_token: `'${randomUUID()}'`, dispatch_started_at: at }),
      object: "pg_catalog.to_regprocedure('public.release_omnichannel_outbox_dispatch(uuid, uuid)')" },
    { down: '20261128170000_storage_quota_reservations.sql', reason: 'reservas de cota', table: 'public.storage_quota_reservations',
      columns: { tenant_id: "'t-ciclo'", company_id: "'c-ciclo'", resource_key: "'asset:1'", size_kib: '1', status: "'released'", expires_at: at, released_at: at },
      object: "pg_catalog.to_regclass('public.storage_quota_reservations')" },
    { down: '20261128180000_billing_subscription_event_order.sql', reason: 'ordem de evento da assinatura', table: 'public.subscriptions',
      columns: { id: `'${randomUUID()}'`, tenant_id: "'t-ciclo'", company_id: "'c-ciclo'", billing_customer_id: `'${randomUUID()}'`, plan_id: `'${randomUUID()}'`,
        status: "'active'", interval: "'monthly'", last_stripe_event_at: at },
      object: "(SELECT attrelid FROM pg_catalog.pg_attribute WHERE attrelid = 'public.subscriptions'::regclass AND attname = 'last_stripe_event_at' AND NOT attisdropped)" },
    { down: '20261128190000_inbox_message_resend_link.sql', reason: 'vínculo de reenvio', table: 'public.inbox_messages',
      columns: message({ resend_of_message_id: `'${resendOriginal}'` }), object: "pg_catalog.to_regclass('public.uq_inbox_messages_resend_of')" },
    { down: '20261128220000_billing_webhook_claim_subscription_tombstone.sql', reason: 'evento Stripe reservado', table: 'public.webhook_events',
      columns: webhook({ claimed_at: at }), object: "pg_catalog.to_regclass('public.billing_subscription_tombstones')" },
    { down: '20261128220000_billing_webhook_claim_subscription_tombstone.sql', reason: 'marcador de assinatura', table: 'public.billing_subscription_tombstones',
      columns: tombstone('canceled'), object: "pg_catalog.to_regclass('public.billing_subscription_tombstones')" },
    { down: '20261128240000_billing_webhook_claim_token_restrictive_marker.sql', reason: 'token de reserva do evento Stripe', table: 'public.webhook_events',
      columns: webhook({ claim_token: `'${randomUUID()}'` }),
      object: "(SELECT oid FROM pg_catalog.pg_policy WHERE polname = 'billing_subscription_tombstones_app_update')" },
    { down: '20261128240000_billing_webhook_claim_token_restrictive_marker.sql', reason: 'marcador com status restritivo', table: 'public.billing_subscription_tombstones',
      columns: tombstone('past_due'), object: "(SELECT oid FROM pg_catalog.pg_policy WHERE polname = 'billing_subscription_tombstones_app_update')" },
    // F3-FIX8 (D, juncoes §6 da FIX7b): o down do DDA apagava os boletos de todas as empresas sem perguntar.
    { down: '20261203001500_f3_dda.sql', reason: 'boletos do DDA', table: 'public.fin_dda_boletos', message: 'DZ23_F3_DDA_DOWN_HAS_ROWS',
      columns: { id: `'${randomUUID()}'`, tenant_id: "'t-ciclo'", company_id: "'c-ciclo'", provider: "'parceiro_asaas'", provider_boleto_id: "'dda-ciclo'",
        beneficiary_name: "'Beneficiário Ciclo'", beneficiary_document: "'52998224725'", amount_cents: '12345', due_date: "'2027-01-10'", linha_digitavel: "''",
        linha_valida: 'false', created_by: "'teste'" },
      object: "pg_catalog.to_regclass('public.fin_dda_boletos')" },
  ];

  /** Grava a linha como dono, sem FK nem gatilho (só nesta transação), e devolve o FORCE RLS. */
  async function insertBare(table: string, columns: Record<string, string>): Promise<void> {
    const { rows } = await client.query<{ conname: string }>(
      "SELECT conname FROM pg_catalog.pg_constraint WHERE conrelid = $1::regclass AND contype = 'f'", [table]);
    for (const row of rows) await client.query(`ALTER TABLE ${table} DROP CONSTRAINT ${JSON.stringify(row.conname)}`);
    await client.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
    await client.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
    await client.query(`INSERT INTO ${table} (${Object.keys(columns).map((name) => JSON.stringify(name)).join(', ')}) VALUES (${Object.values(columns).join(', ')})`);
    await client.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
  }

  it.each(REFUSALS)('5. com dado, down/$down recusa ($reason) e não muda nada', async ({ down, reason, table, columns, object, message: expected }) => {
    await client.query('BEGIN');
    try {
      if (table === 'public.inbox_messages' && columns.resend_of_message_id) {
        await insertBare(table, message({ id: `'${resendOriginal}'` }));
      }
      await insertBare(table, columns);
      await client.query("SELECT pg_catalog.set_config('dz23.allow_weaker_security_down', 'on', true)");
      await client.query('SAVEPOINT recusa');
      const refusal = await client.query(readDown(down)).then(() => null, (error: PgError) => error.message ?? String(error));
      await client.query('ROLLBACK TO SAVEPOINT recusa');
      expect(refusal).toBe(expected ?? `DZ23_F0_DOWN_HAS_ROWS:${reason}`);
      const { rows } = await client.query<{ kept: boolean }>(`SELECT ${object} IS NOT NULL AS kept`);
      expect(rows[0]!.kept, 'o objeto que o down tiraria continua').toBe(true);
    } finally {
      await client.query('ROLLBACK');
    }
  }, STEP_TIMEOUT);

  it.each([
    '20261128250000_c4b_reforcos_rls.sql',
    '20261128270000_b7_limpeza_final.sql',
    '20261128290000_f0g_plataforma_e_catalogo.sql',
  ])('5. sem a chave dz23.allow_weaker_security_down, down/%s recusa antes de mudar qualquer coisa', async (down) => {
    const message = await errorInRolledBackTransaction(async () => {
      await client.query(readDown(down));
    });
    expect(message).toMatch(/^DZ23_F0_DOWN_WEAKENS_SECURITY:/u);
  }, STEP_TIMEOUT);

  // F3-FIX8 (D): a 240000 mexe nos objetos que o down da 220000 apaga; com ela ainda aplicada (linha no ledger), o
  // down da 220000 recusa — os downs são em ordem reversa (no passo 3 a linha da 240000 já saiu antes).
  it('5. down/20261128220000 recusa enquanto a 20261128240000 está aplicada e não muda nada', async () => {
    const message = await errorInRolledBackTransaction(async () => {
      await client.query("SELECT pg_catalog.set_config('dz23.allow_weaker_security_down', 'on', true)");
      await client.query(readDown('20261128220000_billing_webhook_claim_subscription_tombstone.sql'));
    });
    expect(message).toBe('DZ23_F0_DOWN_DEPENDENT_MIGRATION:20261128240000_billing_webhook_claim_token_restrictive_marker.sql');
    const { rows } = await client.query<{ kept: boolean }>("SELECT pg_catalog.to_regclass('public.billing_subscription_tombstones') IS NOT NULL AS kept");
    expect(rows[0]!.kept).toBe(true);
  }, STEP_TIMEOUT);

  // FIX-REV2 (REV2-D1): sem a guarda, este down rodava com a 20261222000300 aplicada e deixava as empresas novas no quadro errado.
  it('5. down/20261221000100 recusa enquanto a 20261222000300 está aplicada e não muda nada', async () => {
    const message = await errorInRolledBackTransaction(async () => {
      await client.query(readDown('20261221000100_f6_acesso_relatorios.sql'));
    });
    expect(message).toMatch(/^DZ23_F6_ACESSO_RELATORIOS_DOWN_DEPENDENT_MIGRATION:20261222000300_fix_pend_89_atendente_agenda_os\.sql: /u);
  }, STEP_TIMEOUT);

  // F3-FIX8 (D): EXECUTE que sobrou para outro papel não aborta o down da 001795 — o próprio down tira (antes só
  // conferia e recusava com DZ23_F3_FIX7A_DOWN_FUNCTION_EXPOSED, sem restaurar a ACL).
  it('5. down/20261203001795 tira o EXECUTE de papel que não é o app (não aborta) — transação desfeita', async () => {
    const message = await errorInRolledBackTransaction(async () => {
      await client.query('GRANT EXECUTE ON FUNCTION dz23_private.f3_anonymize_party_finance(text, text, uuid, text) TO dz23_scheduler');
      await client.query(readDown('20261203001795_f3_fix7a_lgpd_guarda_ausente.sql'));
      const { rows } = await client.query<{ scheduler: boolean; app: boolean }>(`SELECT
        pg_catalog.has_function_privilege('dz23_scheduler', 'dz23_private.f3_anonymize_party_finance(text, text, uuid, text)', 'EXECUTE') AS scheduler,
        pg_catalog.has_function_privilege('dz23_app', 'dz23_private.f3_anonymize_party_finance(text, text, uuid, text)', 'EXECUTE') AS app`);
      expect(rows[0]).toEqual({ scheduler: false, app: true });
    });
    expect(message).toBeNull();
  }, STEP_TIMEOUT);

  it('5. depois das recusas o catálogo segue igual ao da primeira subida', async () => {
    const differences = diff(afterUp.at(-1)!, await snapshot());
    expect(differences, differences.join('\n')).toEqual([]);
  }, STEP_TIMEOUT);

  // F7-LOTE-IA (PEND-211): alguém gravando na hora da migração. Trava de gravação comum numa das tabelas: a ida desiste sem mudar nada, e passa depois.
  it('6. com uma gravação aberta na tabela, a migração desiste inteira e nada muda; quando a gravação termina, ela passa', async () => {
    const trails = readUp('20270101001830_f7_origem_trilhas_rotas.sql');
    const trailTables = [.../v_tables CONSTANT text\[\] := ARRAY\[([^\]]+)\]/u.exec(trails)![1]!.matchAll(/'(\w+)'/gu)].map(([, table]) => table!);
    expect(trailTables.length).toBeGreaterThan(20);
    const busy: Record<string, string[]> = {
      '20270101001800_f7_anexo_xml_da_nota.sql': ['fin_document_attachments'],
      '20270101001801_f7_credenciais_de_uso.sql': ['developer_api_keys'],
      '20270101001820_f7_origem_trilhas.sql': ['inbox_audit_events', 'audit_trail'],
      '20270101001830_f7_origem_trilhas_rotas.sql': [trailTables[0]!, trailTables.at(-1)!],
    };
    const first = ups.indexOf('20270101001800_f7_anexo_xml_da_nota.sql');
    for (let index = ups.length - 1; index >= first; index -= 1) await runDown(ups[index]!);
    const writer = new Client({ connectionString: migrationUrl });
    await writer.connect();
    try {
      for (let index = first; index < ups.length; index += 1) {
        const name = ups[index]!;
        for (const table of busy[name] ?? []) {
          await writer.query('BEGIN');
          await writer.query(`LOCK TABLE public.${table} IN ROW EXCLUSIVE MODE`);
          await client.query('BEGIN');
          const code = await client.query(readUp(name)).then(() => 'PASSOU', (error: { code?: string }) => error.code);
          await client.query('ROLLBACK');
          await writer.query('COMMIT');
          expect(code, `${name} com ${table} em uso`).toBe('55P03');
          expect(diff(afterUp[index - 1]!, await snapshot())).toEqual([]);
        }
        await client.query('BEGIN');
        await client.query(readUp(name));
        await client.query("INSERT INTO schema_migrations (filename, checksum, execution_time_ms, status, error) VALUES ($1, $2, 0, 'applied', NULL)", [name, checksum(readUp(name))]);
        await client.query('COMMIT');
      }
    } finally {
      await writer.end();
    }
    expect(diff(afterUp.at(-1)!, await snapshot())).toEqual([]);
  }, STEP_TIMEOUT);
});
