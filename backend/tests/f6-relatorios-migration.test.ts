import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F6-B1 (estático): migração 20261221000200_f6_relatorios.sql — tabelas próprias dos relatórios (definições e versões,
 * visões salvas, exportações, agendamentos, destinatários, eventos do agendamento e entregas). Só cria: 8 tabelas com as
 * colunas padrão, FK compostas (tenant_id, company_id, <ref>_id), RLS ENABLE + FORCE por dz23.tenant_id/dz23.company_id,
 * REVOKE ALL e GRANT mínimo ao dz23_app (sem DELETE em nenhuma; UPDATE só por coluna nas 4 tabelas editáveis), gatilho de
 * só-inserção nas 4 tabelas de histórico, limite de 20 destinatários por versão, nenhuma função SECURITY DEFINER e o
 * bloco final de conferência. O down/ recusa fora de transação e com linha gravada, e apaga só o que a up criou.
 */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const up = read(new URL('20261221000200_f6_relatorios.sql', scripts));
const down = read(new URL('down/20261221000200_f6_relatorios.sql', scripts));

const DOWN_MARKER = "SELECT pg_catalog.set_config('dz23.f6_down_xid', pg_catalog.txid_current()::text, true);";
const DOWN_GUARD = "IF pg_catalog.txid_current_if_assigned() IS NULL\n     OR pg_catalog.current_setting('dz23.f6_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN";

const MUTABLE = ['report_definitions', 'report_saved_views', 'report_exports', 'report_schedules'] as const;
const APPEND_ONLY = ['report_definition_versions', 'report_schedule_recipients', 'report_schedule_events', 'report_deliveries'] as const;
const TABLES = [...MUTABLE, ...APPEND_ONLY];
const FUNCTIONS = ['dz23_private.report_reject_mutation()', 'dz23_private.report_schedule_recipients_limit()'];

/** Corpo do CREATE TABLE (até o `);` que fecha). */
const tableBody = (table: string) => {
  const start = up.indexOf(`CREATE TABLE public.${table} (`);
  if (start < 0) throw new Error(`tabela ausente: ${table}`);
  return up.slice(start, up.indexOf('\n);', start));
};

describe('F6-B1: migração 20261221000200 (tabelas dos relatórios)', () => {
  it('existe com o par down/ e o bloco padrão (lock_timeout, papel dz23_migrator, search_path vazio e de volta ao padrão)', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql).toContain("RAISE EXCEPTION 'DZ23_F6_RELATORIOS_MIGRATION_ROLE:%'");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
    // A guarda do papel vem antes de qualquer CREATE.
    expect(up.indexOf("RAISE EXCEPTION 'DZ23_F6_RELATORIOS_MIGRATION_ROLE:%'")).toBeLessThan(up.indexOf('CREATE '));
  });

  it('cria exatamente as 8 tabelas report_* com as colunas padrão (só-inserção sem updated_*)', () => {
    const created = [...up.matchAll(/CREATE TABLE public\.(\w+) \(/gu)].map((match) => match[1]);
    expect(created.sort()).toEqual([...TABLES].sort());
    for (const table of TABLES) {
      const body = tableBody(table);
      expect(body, table).toMatch(/\n {4}id uuid DEFAULT pg_catalog\.gen_random_uuid\(\) NOT NULL,\n {4}tenant_id text NOT NULL,\n {4}company_id text NOT NULL,\n/u);
      expect(body, table).toContain('created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL');
      expect(body, table).toContain('created_by text NOT NULL');
      expect(body, table).toContain(`CONSTRAINT ${table}_pkey PRIMARY KEY (id)`);
      expect(body, table).toContain(`CONSTRAINT ${table}_scope_check CHECK`);
    }
    for (const table of MUTABLE) {
      expect(tableBody(table), table).toContain('updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL');
      expect(tableBody(table), table).toContain('updated_by text');
    }
    for (const table of APPEND_ONLY) expect(tableBody(table), table).not.toMatch(/updated_(at|by)/u);
  });

  it('toda tabela report_* tem ENABLE e FORCE ROW LEVEL SECURITY, políticas por empresa e a do migrador', () => {
    for (const table of TABLES) {
      expect(up).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(up).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      expect(up).toContain(`CREATE POLICY ${table}_app_select ON public.${table} FOR SELECT TO dz23_app`);
      expect(up).toContain(`CREATE POLICY ${table}_app_insert ON public.${table} FOR INSERT TO dz23_app`);
      expect(up).toContain(`CREATE POLICY ${table}_migrator ON public.${table} TO dz23_migrator`);
    }
    for (const table of MUTABLE) expect(up).toContain(`CREATE POLICY ${table}_app_update ON public.${table} FOR UPDATE TO dz23_app`);
    for (const table of APPEND_ONLY) expect(up).not.toContain(`CREATE POLICY ${table}_app_update`);
    // Toda política do dz23_app filtra por inquilino E empresa da transação (select + insert por tabela; update = USING + WITH CHECK).
    const scope = /\(tenant_id = pg_catalog\.current_setting\('dz23\.tenant_id'::text, true\)\) AND \(company_id = pg_catalog\.current_setting\('dz23\.company_id'::text, true\)\)/gu;
    expect(up.match(scope)).toHaveLength(TABLES.length * 2 + MUTABLE.length * 2);
    // Nenhuma política do app com `true`.
    expect(up).not.toMatch(/TO dz23_app\s+(USING|WITH CHECK) \(true\)/u);
  });

  it('dz23_app não tem DELETE em nenhuma tabela report_*: REVOKE ALL e GRANT mínimo (UPDATE só por coluna nas editáveis)', () => {
    for (const table of TABLES) {
      expect(up).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
      expect(up).toContain(`REVOKE ALL ON TABLE public.${table} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
      expect(up).toContain(`GRANT SELECT, INSERT ON TABLE public.${table} TO dz23_app;`);
    }
    const grants = up.match(/\nGRANT [^;]*;/gu) ?? [];
    expect(grants.filter((grant) => /DELETE|TRUNCATE|REFERENCES|TRIGGER|ALL PRIVILEGES/u.test(grant))).toEqual([]);
    // UPDATE só como privilégio de coluna e só nas 4 editáveis; nunca nas colunas de chave, escopo, dono ou autoria.
    const updates = grants.filter((grant) => grant.includes('UPDATE'));
    expect(updates).toHaveLength(MUTABLE.length);
    for (const grant of updates) {
      expect(grant).toMatch(/^\nGRANT UPDATE \([a-z0-9_, ]+\) ON TABLE public\.report_(definitions|saved_views|exports|schedules) TO dz23_app;$/u);
      const columns = /\(([^)]*)\)/u.exec(grant)![1]!.split(',').map((column) => column.trim());
      for (const forbidden of ['id', 'tenant_id', 'company_id', 'owner_id', 'requested_by', 'created_at', 'created_by', 'source_kind', 'report_key', 'definition_id', 'idempotency_key', 'request_fingerprint']) {
        expect(columns, grant).not.toContain(forbidden);
      }
    }
    for (const table of APPEND_ONLY) expect(up).not.toMatch(new RegExp(`GRANT[^;]*UPDATE[^;]*public\\.${table} `, 'u'));
    // Nenhum outro papel de execução recebe nada.
    expect(grants.filter((grant) => !/TO dz23_app;$/u.test(grant))).toEqual([]);
  });

  it('só-inserção com gatilho em versions, events, recipients e deliveries (UPDATE/DELETE por linha e TRUNCATE)', () => {
    for (const table of APPEND_ONLY) {
      expect(up).toContain(`CREATE TRIGGER trg_${table}_append_only BEFORE UPDATE OR DELETE ON public.${table}\n  FOR EACH ROW EXECUTE FUNCTION dz23_private.report_reject_mutation();`);
      expect(up).toContain(`CREATE TRIGGER trg_${table}_no_truncate BEFORE TRUNCATE ON public.${table}\n  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.report_reject_mutation();`);
    }
    for (const table of MUTABLE) expect(up).not.toContain(`trg_${table}_append_only`);
    expect(up).toContain("RAISE EXCEPTION 'DZ23_REPORTS_APPEND_ONLY' USING ERRCODE = '42501'");
  });

  it('funções: só as duas de gatilho, SECURITY INVOKER, search_path = pg_catalog, dono dz23_migrator, nada para PUBLIC; nenhuma SECURITY DEFINER', () => {
    const functions = [...up.matchAll(/CREATE (?:OR REPLACE )?FUNCTION ([\w.]+\(\))/gu)].map((match) => match[1]);
    expect(functions.sort()).toEqual([...FUNCTIONS].sort());
    expect(up).not.toMatch(/SECURITY DEFINER/u);
    expect(up.match(/LANGUAGE plpgsql SECURITY INVOKER\n {4}SET search_path TO 'pg_catalog'/gu)).toHaveLength(2);
    for (const fn of FUNCTIONS) {
      expect(up).toContain(`ALTER FUNCTION ${fn} OWNER TO dz23_migrator;`);
      expect(up).toContain(`REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC;`);
    }
  });

  it('chaves e regras no banco: entrega única por (agendamento, ocorrência, destinatário), definição ≤ 16 kB, 20 destinatários, exportação pronta coerente', () => {
    expect(tableBody('report_deliveries')).toContain('CONSTRAINT report_deliveries_once_key UNIQUE (tenant_id, company_id, schedule_id, occurrence_key, recipient_user_id)');
    expect(tableBody('report_deliveries')).toContain("occurrence_key ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}$'::text");
    for (const table of ['report_definitions', 'report_definition_versions']) {
      expect(tableBody(table), table).toContain("pg_catalog.jsonb_typeof(definition) = 'object'::text AND pg_catalog.octet_length((definition)::text) <= 16384");
      expect(tableBody(table), table).toContain("dataset_key ~ '^[a-z_]{3,60}$'::text");
    }
    expect(tableBody('report_saved_views')).toContain('pg_catalog.octet_length((filters)::text) <= 8192');
    expect(tableBody('report_definition_versions')).toContain('CONSTRAINT report_definition_versions_version_key UNIQUE (tenant_id, company_id, definition_id, version)');
    expect(up).toMatch(/CREATE UNIQUE INDEX report_definitions_owner_name_key ON public\.report_definitions USING btree \(tenant_id, company_id, owner_id, pg_catalog\.lower\(name\)\) WHERE \(archived_at IS NULL\);/u);
    expect(tableBody('report_exports')).toMatch(/CONSTRAINT report_exports_ready_check CHECK \(\(status <> 'pronto'::text\) OR \(sha256 IS NOT NULL AND storage_key IS NOT NULL AND byte_size IS NOT NULL/u);
    expect(tableBody('report_exports')).toContain("starts_with(storage_key, (((('tenants/'::text || tenant_id) || '/companies/'::text) || company_id) || '/'::text))");
    for (const table of ['report_exports', 'report_schedules', 'report_definitions', 'report_saved_views']) {
      expect(tableBody(table), table).toMatch(new RegExp(`CONSTRAINT ${table}_idempotency_key UNIQUE \\(tenant_id, company_id, (owner_id|requested_by), idempotency_key\\)`, 'u'));
    }
    expect(tableBody('report_schedule_recipients')).toContain('CONSTRAINT report_schedule_recipients_once_key UNIQUE (tenant_id, company_id, schedule_id, schedule_version, user_id)');
    expect(up).toContain('IF v_count >= 20 THEN');
    expect(up).toContain("RAISE EXCEPTION 'DZ23_REPORT_SCHEDULE_RECIPIENTS_LIMIT:%', NEW.schedule_id USING ERRCODE = '23514'");
    expect(up).toContain('CREATE TRIGGER trg_report_schedule_recipients_limit BEFORE INSERT ON public.report_schedule_recipients');
    // Estados e listas fechadas iguais à ADR-0009 (§2.8 e §2.9).
    expect(tableBody('report_schedules')).toContain("status = ANY (ARRAY['aguardando_autorizacao'::text, 'ativo'::text, 'pausado'::text, 'suspenso'::text, 'encerrado'::text])");
    expect(tableBody('report_exports')).toContain("status = ANY (ARRAY['pendente'::text, 'gerando'::text, 'pronto'::text, 'falhou'::text, 'expirado'::text])");
    expect(tableBody('report_deliveries')).toContain("status = ANY (ARRAY['enviada'::text, 'pulada'::text, 'falhou'::text, 'incerta'::text])");
    expect(tableBody('report_schedule_events')).toContain("kind = ANY (ARRAY['criado'::text, 'editado'::text, 'autorizado'::text, 'pausado'::text, 'retomado'::text, 'suspenso'::text, 'encerrado'::text])");
  });

  it('FK compostas (tenant_id, company_id, <ref>_id) para as tabelas da própria migração', () => {
    const fks: Array<[string, string]> = [
      ['report_definition_versions', 'FOREIGN KEY (tenant_id, company_id, definition_id) REFERENCES public.report_definitions (tenant_id, company_id, id)'],
      ['report_saved_views', 'FOREIGN KEY (tenant_id, company_id, definition_id) REFERENCES public.report_definitions (tenant_id, company_id, id)'],
      ['report_exports', 'FOREIGN KEY (tenant_id, company_id, definition_id, definition_version) REFERENCES public.report_definition_versions (tenant_id, company_id, definition_id, version)'],
      ['report_schedules', 'FOREIGN KEY (tenant_id, company_id, definition_id, definition_version) REFERENCES public.report_definition_versions (tenant_id, company_id, definition_id, version)'],
      ['report_schedule_recipients', 'FOREIGN KEY (tenant_id, company_id, schedule_id) REFERENCES public.report_schedules (tenant_id, company_id, id)'],
      ['report_schedule_events', 'FOREIGN KEY (tenant_id, company_id, schedule_id) REFERENCES public.report_schedules (tenant_id, company_id, id)'],
      ['report_deliveries', 'FOREIGN KEY (tenant_id, company_id, schedule_id) REFERENCES public.report_schedules (tenant_id, company_id, id)'],
      ['report_deliveries', 'FOREIGN KEY (tenant_id, company_id, export_id) REFERENCES public.report_exports (tenant_id, company_id, id)'],
    ];
    for (const [table, fk] of fks) expect(tableBody(table).replace(/\s+/gu, ' '), `${table}: ${fk}`).toContain(fk);
    expect(up).not.toMatch(/FOREIGN KEY \((?!tenant_id, company_id)/u);
  });

  it('o bloco final confere RLS, políticas, privilégios (por papel e por coluna), gatilhos, funções e o dono de toda SECURITY DEFINER', () => {
    for (const code of ['RLS_MISSING:%', 'POLICY:%', 'PRIVILEGE:%:%:%', 'PRIVILEGE:%:%:leitura', 'PRIVILEGE:%:dz23_app:acesso-minimo', 'PRIVILEGE:%:dz23_app:UPDATE-tabela',
      'PRIVILEGE:%:dz23_app:UPDATE:%', 'PRIVILEGE:%:PUBLIC', 'TRIGGER_MISSING:%:%', 'FUNCTION_UNSAFE:%', 'SECURITY_DEFINER_OWNER:%']) {
      expect(up).toContain(`RAISE EXCEPTION 'DZ23_F6_RELATORIOS_${code}'`);
    }
    expect(up.lastIndexOf('DO $f6b1_check$')).toBeGreaterThan(up.lastIndexOf('GRANT '));
  });

  it('não altera tabela existente nem apaga dado (só cria)', () => {
    for (const forbidden of [/ALTER TABLE public\.(?!report_)/u, /\bDROP\b/u, /\bDELETE FROM\b/u, /\bUPDATE public\./u, /\bTRUNCATE public\./u, /CREATE (OR REPLACE )?VIEW/u]) {
      expect(up).not.toMatch(forbidden);
    }
  });

  it('o down recusa fora de transação e com linha gravada ANTES de apagar, e apaga só o que a up criou', () => {
    const outside = down.indexOf("RAISE EXCEPTION 'DZ23_F6_RELATORIOS_DOWN_NOT_IN_TRANSACTION'");
    const withRows = down.indexOf("RAISE EXCEPTION 'DZ23_F6_RELATORIOS_DOWN_COM_DADOS:%:%'");
    const firstDrop = down.indexOf('DROP ');
    expect(outside).toBeGreaterThan(0);
    expect(withRows).toBeGreaterThan(outside);
    expect(firstDrop).toBeGreaterThan(withRows);
    expect(down).toContain(`${DOWN_GUARD}\n    RAISE EXCEPTION 'DZ23_F6_RELATORIOS_DOWN_NOT_IN_TRANSACTION'`);
    expect(down.indexOf(DOWN_MARKER)).toBeGreaterThan(-1);
    expect(down.indexOf(DOWN_MARKER)).toBeLessThan(down.indexOf(DOWN_GUARD));
    // Os DROPs: as 8 tabelas (filhas antes das mães) e as 2 funções — nada mais.
    const drops = [...down.matchAll(/DROP (TABLE|FUNCTION) ([\w.]+(?:\(\))?);/gu)].map((match) => `${match[1]} ${match[2]}`);
    expect(drops).toEqual([
      'TABLE public.report_deliveries', 'TABLE public.report_schedule_events', 'TABLE public.report_schedule_recipients', 'TABLE public.report_schedules',
      'TABLE public.report_exports', 'TABLE public.report_saved_views', 'TABLE public.report_definition_versions', 'TABLE public.report_definitions',
      'FUNCTION dz23_private.report_schedule_recipients_limit()', 'FUNCTION dz23_private.report_reject_mutation()',
    ]);
    expect(down.match(/\bDROP\b/gu)).toHaveLength(drops.length);
    expect(down).not.toMatch(/\bCASCADE\b|\bDELETE FROM\b|\bUPDATE public\./u);
    expect(down).not.toContain('transaction_timestamp');
  });
});
