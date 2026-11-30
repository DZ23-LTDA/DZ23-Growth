import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/*
 * F0-D8b (DEC-51): conferência estática da migração que leva o envio `outbound_send` para o
 * processo dedicado. O efeito no banco real está em omnichannel-outbound-dispatch.integration.test.ts.
 */
const name = '20261128140000_omnichannel_outbound_dispatch.sql';
const sql = readFileSync(new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url), 'utf8').replace(/\r\n/gu, '\n');

const functions = [...sql.matchAll(/^CREATE (?:OR REPLACE )?FUNCTION (public\.\w+)\(([^)]*)\) RETURNS[\s\S]*?\n {4}AS \$\$\n([\s\S]*?)\n\$\$;$/gmu)]
  .map((match) => ({ name: match[1]!, args: match[2]!, header: match[0]!.slice(0, match[0]!.indexOf('AS $$')), body: match[3]! }));
const fn = (fnName: string, args?: string) => functions.find((item) => item.name === `public.${fnName}` && (args === undefined || item.args === args))!;
const tablesOf = (body: string) => new Set([...body.matchAll(/\b(?:FROM|UPDATE|JOIN|INTO)\s+([a-z_]+\.[a-z_]+)/gu)].map((m) => m[1]).filter((t) => t!.startsWith('public.') && !t!.includes('_omnichannel_')));

describe(`migração ${name} (F0-D8b)`, () => {
  it('roda na transação do motor, como migrador, sem vazar configuração', () => {
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).not.toMatch(/set_config\([^)]*false\)/u);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain('SET LOCAL search_path TO DEFAULT;');
  });

  it('recusa papel do worker pré-existente com atributo perigoso e varre o catálogo no fim', () => {
    expect(sql).toContain('AND (rolsuper OR rolbypassrls OR rolinherit OR rolcreatedb OR rolcreaterole OR rolreplication)');
    expect(sql).toContain('DZ23_DATABASE_ROLE_ATTRIBUTES_FORBIDDEN:dz23_omnichannel_worker');
    expect(sql).toContain('DZ23_RUNTIME_ROLE_MEMBERSHIP_FORBIDDEN:dz23_omnichannel_worker');
    // Nenhuma SECURITY DEFINER para PUBLIC; o worker só executa as funções dele.
    expect(sql).toContain("AND pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE')");
    expect(sql).toContain('DZ23_SECURITY_DEFINER_EXECUTABLE_BY_PUBLIC');
    expect(sql).toContain('AND NOT (p.oid = ANY (worker_oids))');
    expect(sql).toContain('DZ23_OMNICHANNEL_WORKER_FOREIGN_FUNCTION');
  });

  it('não edita a migração já aplicada: só acrescenta (colunas, overload e CREATE OR REPLACE)', () => {
    expect(sql).toContain('ADD COLUMN provider_message_id text');
    expect(sql).toContain('ADD COLUMN dispatch_token uuid');
    expect(sql).not.toMatch(/DROP (TABLE|COLUMN|POLICY|ROLE)/u);
    // O único DROP é o do backlog, que muda o tipo de retorno.
    expect([...sql.matchAll(/^DROP FUNCTION ([^;]+);$/gmu)].map((m) => m[1])).toEqual(['public.omnichannel_outbox_backlog()']);
  });

  it('cada papel executa só as suas funções; nada para PUBLIC e nenhuma tabela para o worker', () => {
    const grants = [...sql.matchAll(/^GRANT ALL ON FUNCTION (public\.\w+)\(([^)]*)\) TO (\w+);$/gmu)].map((m) => `${m[1]}(${m[2]}) ${m[3]}`);
    expect(grants).toEqual([
      'public.claim_omnichannel_outbox(p_batch integer, p_lease_ms integer, p_effects text[]) dz23_omnichannel_worker',
      'public.complete_omnichannel_outbox_sent(p_id uuid, p_token uuid, p_provider_message_id text) dz23_omnichannel_worker',
      'public.fail_omnichannel_outbox(p_id uuid, p_token uuid, p_reason_code text, p_permanent boolean) dz23_omnichannel_worker',
      'public.omnichannel_outbox_backlog() dz23_omnichannel_worker',
      'public.begin_omnichannel_outbox_dispatch(p_id uuid, p_token uuid) dz23_app',
      'public.finish_omnichannel_outbox_dispatch(p_id uuid, p_token uuid, p_provider_message_id text) dz23_app',
    ]);
    for (const grant of grants) {
      const signature = grant.replace(/ \w+$/u, '');
      expect(sql, signature).toContain(`REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;`);
    }
    expect(sql).not.toMatch(/TO PUBLIC;/iu);
    // F0-B7 (auditoria DeepSeek da D8): regex sem depender de caixa.
    expect(sql).not.toMatch(/^GRANT [^\n]* ON (TABLE|ALL TABLES|SEQUENCE|ALL SEQUENCES|SCHEMA)[^\n]*;$/imu);
    expect(sql).toContain('DZ23_OMNICHANNEL_WORKER_TABLE_PRIVILEGE');
    expect(sql).toContain('DZ23_OMNICHANNEL_WORKER_FUNCTION_LEAKED_TO_APP');
    expect(sql).toContain('DZ23_OMNICHANNEL_DISPATCH_FUNCTION_LEAKED_TO_WORKER');
  });

  it('todas as funções são SECURITY DEFINER com search_path fixo', () => {
    expect(functions.map((item) => item.name).sort()).toEqual([
      'public.begin_omnichannel_outbox_dispatch',
      'public.claim_omnichannel_outbox',
      'public.claim_omnichannel_outbox',
      'public.complete_omnichannel_outbox',
      'public.complete_omnichannel_outbox_sent',
      'public.fail_omnichannel_outbox',
      'public.finish_omnichannel_outbox_dispatch',
      'public.omnichannel_outbox_backlog',
    ]);
    for (const item of functions) {
      expect(item.header, item.name).toMatch(/ SECURITY DEFINER\n {4}SET search_path TO 'pg_catalog'\n/u);
      expect(item.body, item.name).not.toMatch(/workspace_records/u);
    }
  });

  it('as funções da API conferem id + lease vivo, só na fila, e não usam o escopo do chamador', () => {
    for (const item of [fn('begin_omnichannel_outbox_dispatch'), fn('finish_omnichannel_outbox_dispatch')]) {
      expect(tablesOf(item.body), item.name).toEqual(new Set(['public.inbox_channel_outbox']));
      expect(item.body, item.name).toContain("outbox.effect = 'outbound_send'");
    }
    const begin = fn('begin_omnichannel_outbox_dispatch').body;
    expect(begin).toContain('AND outbox.lease_token = p_token');
    expect(begin).toContain('AND outbox.lease_expires_at > pg_catalog.now()');
    expect(begin).toContain("AND outbox.status = 'processing'");
    expect(begin).toContain('FOR UPDATE');
    expect(begin).toContain("v_outcome := 'already_sent'");
    expect(begin).toContain("v_outcome := 'in_progress'");
    // Não mexe em updated_at: a renovação mede a duração do lease por ele.
    expect(begin).not.toMatch(/updated_at\s*=/u);
    expect(fn('finish_omnichannel_outbox_dispatch').body).toContain('AND outbox.dispatch_token = p_token');
  });

  it('o worker só declara enviado com o provider_message_id que a API gravou, no lease e no escopo', () => {
    const sent = fn('complete_omnichannel_outbox_sent').body;
    expect(tablesOf(sent)).toEqual(new Set(['public.inbox_channel_outbox']));
    for (const guard of ["AND outbox.effect = 'outbound_send'", "AND outbox.status = 'processing'", 'AND outbox.lease_token = p_token',
      'AND outbox.lease_expires_at > pg_catalog.now()', 'AND outbox.provider_message_id = p_provider_message_id',
      '(v_tenant_id IS NULL OR (outbox.tenant_id = v_tenant_id AND outbox.company_id = v_company_id))', 'OMNICHANNEL_OUTBOX_SCOPE_INCOMPLETE']) {
      expect(sent, guard).toContain(guard);
    }
  });

  it('a falha valida o motivo, aplica backoff/dead_letter e marca a mensagem só no escopo da linha', () => {
    const fail = fn('fail_omnichannel_outbox').body;
    expect(tablesOf(fail)).toEqual(new Set(['public.inbox_channel_outbox', 'public.inbox_messages', 'public.inbox_audit_events']));
    expect(fail).toContain("p_reason_code !~ '^[A-Z][A-Z0-9_]{0,99}$'");
    expect(fail).toContain("CASE WHEN p_permanent OR outbox.attempts + 1 >= v_max_attempts THEN 'dead_letter' ELSE 'pending' END");
    expect(fail).toContain('AND outbox.lease_token = p_token');
    expect(fail).toContain("pg_catalog.set_config('dz23.tenant_id', v_row.tenant_id, true)");
    expect(fail).toContain('message.tenant_id = v_row.tenant_id AND message.company_id = v_row.company_id');
  });

  it('o claim mantém reason_code; a versão de dois argumentos segue só inbound', () => {
    const claim3 = fn('claim_omnichannel_outbox', 'p_batch integer, p_lease_ms integer, p_effects text[]').body;
    expect(claim3).toContain("THEN 'OUTBOX_LEASE_EXHAUSTED' ELSE outbox.reason_code END");
    expect(claim3).not.toMatch(/reason_code = CASE[^\n]*ELSE NULL END/u);
    expect(claim3).toContain('WHERE outbox.effect = ANY (p_effects)');
    expect(claim3).toContain('OMNICHANNEL_OUTBOX_EFFECTS_INVALID');
    expect(claim3).toContain('FOR UPDATE SKIP LOCKED');
    expect(fn('claim_omnichannel_outbox', 'p_batch integer, p_lease_ms integer').body)
      .toContain("public.claim_omnichannel_outbox(p_batch, p_lease_ms, ARRAY['inbound_received']::text[])");
    // Concluir pela função antiga continua só para inbound; a renovação vale para os dois.
    expect(fn('complete_omnichannel_outbox').body).toContain("AND (outbox.effect = 'inbound_received' OR p_status = 'processing')");
  });

  it('o backlog conta dead_letter e recusa escopo pela metade', () => {
    const backlog = fn('omnichannel_outbox_backlog').body;
    expect(fn('omnichannel_outbox_backlog').header).toContain('RETURNS TABLE(backlog bigint, oldest_pending_seconds double precision, dead_letter bigint)');
    expect(backlog).toContain('OMNICHANNEL_OUTBOX_SCOPE_INCOMPLETE');
    expect(backlog).toContain("FILTER (WHERE outbox.status = 'dead_letter')");
    expect(tablesOf(backlog)).toEqual(new Set(['public.inbox_channel_outbox']));
  });
});
