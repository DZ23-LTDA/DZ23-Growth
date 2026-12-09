import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/*
 * F3-FIX8: a migração 20261203001797 e os downs mexidos (texto). O comportamento no Postgres está em
 * f3-fix8.integration.test.ts (gatilho e LGPD) e migration-cycle.integration.test.ts (up → down → up e recusas).
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203001797_f3_fix8_evento_contabil_e_guarda.sql';
const read = (path: string) => readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
const sql = read(resolve(scripts, name));
const down = read(resolve(scripts, 'down', name));
const between = (text: string, start: string, end: string) => {
  const from = text.indexOf(start);
  const to = text.indexOf(end, from + start.length);
  expect(from, start).toBeGreaterThanOrEqual(0);
  expect(to, end).toBeGreaterThan(from);
  return text.slice(from, to);
};

describe(`F3-FIX8: migração ${name}`, () => {
  it('padrão do motor: lock_timeout, só o migrador, dependências (001770 e 001795), search_path vazio, sem BEGIN/COMMIT', () => {
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain('DZ23_F3_FIX8_UP_DEPENDENCY_MISSING');
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT);/mu);
  });

  it('gatilho: chaves de source/audit/correlation/ruleVersion, papel do catálogo, centavos inteiros e tipo do estorno; continua INVOKER', () => {
    const check = between(sql, 'CREATE OR REPLACE FUNCTION dz23_private.accounting_event_check()', '$check$;');
    expect(check).not.toContain('SECURITY DEFINER');
    expect(check).toContain("SET search_path TO 'pg_catalog'");
    for (const keys of ["ARRAY['domain', 'entity', 'entityId', 'eventId']", "ARRAY['actorId', 'actorKind', 'auditAction']",
      "ARRAY['correlationId', 'causationId', 'idempotencyKey']", "ARRAY['money', 'postings']"]) expect(check).toContain(keys);
    // O catálogo de papéis do banco é o mesmo do TypeScript.
    const roles = between(check, 'c_roles CONSTANT text[] := ARRAY[', '];').replace(/\s+/gu, ' ');
    for (const role of ['principal', 'multa', 'juros', 'desconto', 'acrescimo_renegociacao', 'abatimento_renegociacao', 'tarifa', 'transferencia_saida',
      'transferencia_entrada', 'saldo_inicial', 'recebido_sem_titulo', 'estorno_provedor']) expect(roles).toContain(`'${role}'`);
    expect(check).toContain("pg_catalog.jsonb_typeof(line -> 'amountCents') IS DISTINCT FROM 'number'");
    expect(check).toContain("pg_catalog.trunc((line ->> 'amountCents')::numeric)");
    expect(check).toContain("HINT = 'DZ23_ACCOUNTING_EVENT_REVERSAL_TYPE'");
    expect(check).toContain("HINT = 'DZ23_ACCOUNTING_EVENT_REVERSAL_OF_REVERSAL'");
  });

  it('anonimização: todos os registros de guarda (sem LIMIT 1), recusa só com financeiro, mesma ACL; conferência final com proowner', () => {
    const fn = between(sql, 'CREATE OR REPLACE FUNCTION dz23_private.f3_anonymize_party_finance', '$anonymize$;');
    expect(fn).toContain('LANGUAGE plpgsql SECURITY DEFINER');
    expect(fn.replace(/--[^\n]*/gu, '')).not.toMatch(/LIMIT 1/u);
    expect(fn).toContain("IF v_has_finance AND v_records = 0 THEN\n    RAISE EXCEPTION 'PRIVACY_RETENTION_RECORD_MISSING'");
    expect(fn).toContain("ELSIF v_has_finance AND v_names IS NULL AND v_documents IS NULL THEN\n    RAISE EXCEPTION 'PRIVACY_RETENTION_RECORD_EMPTY'");
    expect(fn).not.toMatch(/f3_privacy_text_identifies\([^)]*v_document\)/u);
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION dz23_private.f3_anonymize_party_finance(text, text, uuid, text) TO dz23_app;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.f3_privacy_text_identifies_any(text, text, text[]) FROM PUBLIC;');
    const check = sql.slice(sql.indexOf('DO $f3fix8_check$'));
    expect(check).toContain("WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')");
    expect(check).toContain('DZ23_F3_FIX8_UP_DEFINER_OWNER');
  });

  it('down: só como migrador; volta os corpos da 001770 e da 001795 (texto igual) e apaga a auxiliar', () => {
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    const upCheck = between(read(resolve(scripts, '20261203001770_f3_eventos_contabeis.sql')), 'CREATE FUNCTION dz23_private.accounting_event_check()', '$check$;');
    expect(down).toContain(upCheck.replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION'));
    const up795 = between(read(resolve(scripts, '20261203001795_f3_fix7a_lgpd_guarda_ausente.sql')), 'CREATE OR REPLACE FUNCTION dz23_private.f3_anonymize_party_finance', '$anonymize$;');
    expect(down).toContain(up795);
    expect(down).toContain('DROP FUNCTION dz23_private.f3_privacy_text_identifies_any(text, text, text[]);');
  });
});

describe('F3-FIX8 (D): downs que recusam em vez de apagar/deixar órfão', () => {
  const downOf = (file: string) => read(resolve(scripts, 'down', file));

  it('001500 (DDA): recusa com boleto guardado, à prova de RLS (trava + NO FORCE + row_security off) ANTES do DROP', () => {
    const text = downOf('20261203001500_f3_dda.sql');
    const guard = text.indexOf("RAISE EXCEPTION 'DZ23_F3_DDA_DOWN_HAS_ROWS'");
    expect(guard).toBeGreaterThan(0);
    for (const step of ['LOCK TABLE public.fin_dda_boletos IN ACCESS EXCLUSIVE MODE;', 'ALTER TABLE public.fin_dda_boletos NO FORCE ROW LEVEL SECURITY;',
      "PERFORM pg_catalog.set_config('row_security', 'off', true);", 'PERFORM 1 FROM public.fin_dda_boletos LIMIT 1;']) {
      expect(text.indexOf(step), step).toBeGreaterThan(0);
      expect(text.indexOf(step), step).toBeLessThan(guard);
    }
    expect(guard).toBeLessThan(text.indexOf('DROP TABLE IF EXISTS public.fin_dda_boletos;'));
  });

  it('130000/140000: item pendente na fila (inbound_received/outbound_send) recusa', () => {
    expect(downOf('20261128130000_omnichannel_worker_role.sql')).toContain("WHERE effect = 'inbound_received' AND status = 'pending'");
    expect(downOf('20261128140000_omnichannel_outbound_dispatch.sql')).toContain("WHERE effect = 'outbound_send' AND status = 'pending'");
  });

  it('220000: cabeçalho de ordem inversa e recusa com a 240000 ainda no ledger', () => {
    const text = downOf('20261128220000_billing_webhook_claim_subscription_tombstone.sql');
    expect(text).toContain('ORDEM INVERSA OBRIGATÓRIA');
    expect(text).toContain("PERFORM 1 FROM public.schema_migrations WHERE filename = '20261128240000_billing_webhook_claim_token_restrictive_marker.sql';");
    expect(text.indexOf('DZ23_F0_DOWN_DEPENDENT_MIGRATION')).toBeLessThan(text.indexOf('DROP TABLE public.billing_subscription_tombstones;'));
  });

  it('001795: o down tira o EXECUTE dos papéis que a conferência exige sem ele', () => {
    expect(downOf('20261203001795_f3_fix7a_lgpd_guarda_ausente.sql'))
      .toContain('REVOKE ALL ON FUNCTION dz23_private.f3_anonymize_party_finance(text, text, uuid, text) FROM dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;');
  });
});
