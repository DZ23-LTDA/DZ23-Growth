import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/*
 * F0-D8 (A06): conferência estática da migração do papel do worker dedicado da fila do
 * omnichannel. O efeito no banco real está em omnichannel-worker-role.integration.test.ts.
 */
const name = '20261128130000_omnichannel_worker_role.sql';
const sql = readFileSync(new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url), 'utf8').replace(/\r\n/gu, '\n');

const functions = [...sql.matchAll(/^CREATE FUNCTION (public\.\w+)\(([^)]*)\) RETURNS[\s\S]*?\n {4}AS \$\$\n([\s\S]*?)\n\$\$;$/gmu)]
  .map((match) => ({ name: match[1]!, args: match[2]!, header: match[0]!.slice(0, match[0]!.indexOf('AS $$')), body: match[3]! }));

describe(`migração ${name} (F0-D8)`, () => {
  it('cria o papel só se faltar, sem login, sem senha e sem atalho de RLS', () => {
    expect(sql).toContain("IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'dz23_omnichannel_worker') THEN");
    expect(sql).toContain('CREATE ROLE dz23_omnichannel_worker NOLOGIN NOSUPERUSER NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;');
    const code = sql.replace(/--[^\n]*/gu, '');
    expect(code).not.toMatch(/\bPASSWORD\b/u);
    expect(code).not.toMatch(/\bLOGIN\b(?<!NOLOGIN)/u);
    expect(sql).toContain('DZ23_DATABASE_ROLE_MUST_NOT_BYPASS_RLS:dz23_omnichannel_worker');
    expect(sql).toContain('DZ23_DATABASE_ROLE_MUST_BE_NOINHERIT:dz23_omnichannel_worker');
    expect(sql).toContain('DZ23_RUNTIME_ROLE_MEMBERSHIP_FORBIDDEN:dz23_omnichannel_worker');
  });

  it('roda na transação do motor sem vazar configuração', () => {
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/imu);
    expect(sql).not.toMatch(/set_config\([^)]*false\)/iu);
  });

  it('o papel não recebe tabela nem sequência, só EXECUTE nas três funções da fila', () => {
    expect(sql).not.toMatch(/^GRANT [^\n]* ON (TABLE|ALL TABLES|SEQUENCE|ALL SEQUENCES|SCHEMA)[^\n]* TO dz23_omnichannel_worker;$/imu);
    expect(sql).toContain('REVOKE ALL ON ALL TABLES IN SCHEMA public, dz23_api, dz23_private FROM dz23_omnichannel_worker;');
    expect(sql).toContain('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public, dz23_api, dz23_private FROM dz23_omnichannel_worker;');
    const grants = [...sql.matchAll(/^GRANT ALL ON FUNCTION (public\.\w+)\(([^)]*)\) TO (\w+);$/gmu)].map((m) => `${m[1]}(${m[2]}) ${m[3]}`);
    expect(grants).toEqual([
      'public.claim_omnichannel_outbox(p_batch integer, p_lease_ms integer) dz23_omnichannel_worker',
      'public.complete_omnichannel_outbox(p_id uuid, p_token uuid, p_status text) dz23_omnichannel_worker',
      'public.omnichannel_outbox_backlog() dz23_omnichannel_worker',
    ]);
    expect(sql).not.toMatch(/TO PUBLIC;/iu);
    // Falha fechado se sobrar privilégio de tabela ou se a aplicação puder executar as funções.
    expect(sql).toContain('DZ23_OMNICHANNEL_WORKER_TABLE_PRIVILEGE');
    expect(sql).toContain('DZ23_OMNICHANNEL_WORKER_FUNCTION_LEAKED_TO_APP');
  });

  it('as funções são SECURITY DEFINER com search_path fixo e sem PUBLIC', () => {
    expect(functions.map((fn) => `${fn.name}(${fn.args})`)).toEqual([
      'public.claim_omnichannel_outbox(p_batch integer, p_lease_ms integer)',
      'public.complete_omnichannel_outbox(p_id uuid, p_token uuid, p_status text)',
      'public.omnichannel_outbox_backlog()',
    ]);
    for (const fn of functions) {
      expect(fn.header, fn.name).toMatch(/ SECURITY DEFINER\n {4}SET search_path TO 'pg_catalog'\n/u);
      expect(sql, fn.name).toContain(`REVOKE ALL ON FUNCTION ${fn.name}(${fn.args}) FROM PUBLIC;`);
      // Só a fila: nada de workspace_records nem de outra tabela.
      const tables = [...fn.body.matchAll(/\b(?:FROM|UPDATE|JOIN|INTO)\s+([a-z_]+\.[a-z_]+)/gu)].map((m) => m[1]);
      expect(new Set(tables), fn.name).toEqual(new Set(['public.inbox_channel_outbox']));
      expect(fn.body, fn.name).not.toMatch(/workspace_records/u);
    }
  });

  it('respeita o escopo por inquilino e o lease', () => {
    for (const fn of functions.filter((f) => f.name !== 'public.omnichannel_outbox_backlog')) {
      expect(fn.body, fn.name).toContain("pg_catalog.current_setting('dz23.tenant_id', true)");
      expect(fn.body, fn.name).toContain("pg_catalog.current_setting('dz23.company_id', true)");
      expect(fn.body, fn.name).toContain('OMNICHANNEL_OUTBOX_SCOPE_INCOMPLETE');
      expect(fn.body, fn.name).toContain('(v_tenant_id IS NULL OR (outbox.tenant_id = v_tenant_id AND outbox.company_id = v_company_id))');
      expect(fn.body, fn.name).toContain("outbox.effect = 'inbound_received'");
    }
    const claim = functions.find((f) => f.name === 'public.claim_omnichannel_outbox')!.body;
    expect(claim).toContain('FOR UPDATE SKIP LOCKED');
    const complete = functions.find((f) => f.name === 'public.complete_omnichannel_outbox')!.body;
    expect(complete).toContain('AND outbox.lease_token = p_token');
    expect(complete).toContain('AND outbox.lease_expires_at > pg_catalog.now()');
    expect(complete).toContain("AND outbox.status = 'processing'");
    // A política nova é só do migrador (dono das funções); a aplicação segue presa ao escopo.
    expect(sql).toContain('CREATE POLICY inbox_channel_outbox_migrator ON public.inbox_channel_outbox TO dz23_migrator USING (true) WITH CHECK (true);');
    expect([...sql.matchAll(/^CREATE POLICY /gmu)]).toHaveLength(1);
  });

  it('não cita nenhum padrão proibido pelo guarda de escopo', async () => {
    const config = await import(pathToFileURL(fileURLToPath(new URL('../../scripts/product-scope.config.mjs', import.meta.url))).href) as {
      FORBIDDEN_PATTERNS: Array<{ id: string; regex: RegExp }>;
    };
    const hits = sql.split('\n').flatMap((line, index) => config.FORBIDDEN_PATTERNS
      .filter((pattern) => new RegExp(pattern.regex.source, pattern.regex.flags.replace('g', '')).test(line))
      .map((pattern) => `${index + 1}:${pattern.id}`));
    expect(hits).toEqual([]);
  });
});
