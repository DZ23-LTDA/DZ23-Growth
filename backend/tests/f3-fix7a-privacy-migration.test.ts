import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/*
 * F3-FIX7a: a migração 20261203001795 (texto). O comportamento no Postgres está em
 * privacy-homonimos-fix7a.integration.test.ts (banco descartável dz23_f3_fix7a, com o ciclo down → up conferido).
 *   - troca SÓ o corpo de dz23_private.f3_anonymize_party_finance (CREATE OR REPLACE, mesma assinatura), que fica
 *     igual ao da 001700 mais a recusa do registro de guarda ausente (PRIVACY_RETENTION_RECORD_MISSING) ou vazio
 *     (PRIVACY_RETENTION_RECORD_EMPTY) e o documento guardado sem máscara;
 *   - dono dz23_migrator, REVOKE de PUBLIC, EXECUTE só para dz23_app; bloco final que falha fechado;
 *   - o down volta exatamente o corpo da 001700.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203001795_f3_fix7a_lgpd_guarda_ausente.sql';
const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const up = read(resolve(scripts, name));
const down = read(resolve(scripts, 'down', name));
const original = read(resolve(scripts, '20261203001700_f3_lgpd_financeiro.sql'));

const SIGNATURE = 'dz23_private.f3_anonymize_party_finance(p_tenant_id text, p_company_id text, p_party_id uuid, p_protocol text) RETURNS jsonb';

/** O corpo da função (do CREATE até o `$anonymize$;` final), sem o "OR REPLACE". */
function functionBody(text: string): string {
  const start = text.search(/CREATE (OR REPLACE )?FUNCTION dz23_private\.f3_anonymize_party_finance\(/u);
  expect(start, 'CREATE FUNCTION').toBeGreaterThanOrEqual(0);
  const end = text.indexOf('$anonymize$;', start);
  expect(end, '$anonymize$;').toBeGreaterThan(start);
  return text.slice(start, end + '$anonymize$;'.length).replace('CREATE OR REPLACE FUNCTION', 'CREATE FUNCTION');
}

/** O trecho novo da FIX7a dentro do corpo (do comentário até a normalização do documento, inclusive). */
function fix7aBlock(body: string): string {
  const start = body.indexOf('  -- F3-FIX7a: sem o registro de guarda deste pedido');
  const marker = "  v_document := NULLIF(pg_catalog.regexp_replace(pg_catalog.upper(COALESCE(v_document, '')), '[^0-9A-Z]', '', 'g'), '');\n";
  const end = body.indexOf(marker, start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  return body.slice(start, end + marker.length);
}

describe('F3-FIX7a: migração 20261203001795 (guarda ausente na anonimização do financeiro)', () => {
  it('existe, com o down, e roda como dz23_migrator com lock_timeout e search_path vazio', () => {
    expect(up).not.toBe('');
    expect(down).not.toBe('');
    for (const text of [up, down]) {
      expect(text).toContain("SET LOCAL lock_timeout = '5s';");
      expect(text).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(text).toMatch(/IF CURRENT_USER <> 'dz23_migrator'\s+AND NOT EXISTS \(SELECT 1 FROM pg_catalog\.pg_roles WHERE rolname = CURRENT_USER AND rolsuper\) THEN/u);
      expect(text).toContain('SET LOCAL search_path TO DEFAULT;');
    }
  });

  it('só troca o corpo da função: CREATE OR REPLACE com a mesma assinatura; nada de tabela, gatilho ou dado', () => {
    expect(up).toContain(`CREATE OR REPLACE FUNCTION ${SIGNATURE}`);
    expect(up.match(/CREATE (OR REPLACE )?FUNCTION/gu)).toHaveLength(1);
    expect(up).not.toMatch(/\b(CREATE|ALTER|DROP) (TABLE|TRIGGER|POLICY)\b|\bINSERT INTO\b|\bDELETE FROM public\.(?!fin_party_dunning_prefs)/u);
    expect(up).toContain('LANGUAGE plpgsql SECURITY DEFINER');
    expect(up).toContain("SET search_path TO 'pg_catalog'");
  });

  it('o corpo novo é o da 001700 mais o bloco da FIX7a, logo depois do SELECT do registro de guarda', () => {
    const body = functionBody(up);
    const block = fix7aBlock(body);
    expect(body.replace(block, '')).toBe(functionBody(original));
    expect(body).toContain("   ORDER BY (rr.source = 'fin_bank_transaction'), rr.created_at, rr.id\n   LIMIT 1;\n" + block);
  });

  it('registro ausente com financeiro da pessoa → PRIVACY_RETENTION_RECORD_MISSING; sem nome nem documento → EMPTY; documento sem máscara', () => {
    const block = fix7aBlock(functionBody(up));
    expect(block).toMatch(/IF NOT FOUND THEN\n\s+IF \(EXISTS \(SELECT 1 FROM public\.fin_documents d WHERE[^\n]+d\.party_id = p_party_id\)/u);
    expect(block).toMatch(/OR EXISTS \(SELECT 1 FROM public\.fin_pix_mandates m WHERE[^\n]+m\.party_id = p_party_id\)/u);
    expect(block).toMatch(/OR EXISTS \(SELECT 1 FROM public\.fin_ledger_entries e WHERE[^\n]+e\.party_id = p_party_id\)\) THEN/u);
    expect(block).toMatch(/RAISE EXCEPTION 'PRIVACY_RETENTION_RECORD_MISSING' USING ERRCODE = '42501'/u);
    expect(block).toMatch(/ELSIF NULLIF\(dz23_private\.search_normalize\(v_name\), ''\) IS NULL/u);
    expect(block).toMatch(/RAISE EXCEPTION 'PRIVACY_RETENTION_RECORD_EMPTY' USING ERRCODE = '42501'/u);
    expect(block).toContain("v_document := NULLIF(pg_catalog.regexp_replace(pg_catalog.upper(COALESCE(v_document, '')), '[^0-9A-Z]', '', 'g'), '');");
  });

  it('dono, ACL e bloco final que falha fechado (dono, SECURITY DEFINER, search_path, sem PUBLIC, só dz23_app, proowner)', () => {
    for (const [text, tag] of [[up, 'UP'], [down, 'DOWN']] as const) {
      expect(text).toContain('ALTER FUNCTION dz23_private.f3_anonymize_party_finance(text, text, uuid, text) OWNER TO dz23_migrator;');
      expect(text).toContain('REVOKE ALL ON FUNCTION dz23_private.f3_anonymize_party_finance(text, text, uuid, text) FROM PUBLIC;');
      expect(text).toContain('GRANT EXECUTE ON FUNCTION dz23_private.f3_anonymize_party_finance(text, text, uuid, text) TO dz23_app;');
      expect(text).not.toMatch(/GRANT EXECUTE ON FUNCTION [^;]+ TO (dz23_scheduler|dz23_rotation_verifier|dz23_omnichannel_worker|PUBLIC)/u);
      for (const code of ['FUNCTION_UNSAFE', 'FUNCTION_PUBLIC', 'FUNCTION_EXPOSED', 'APP_ACCESS', 'DEFINER_OWNER']) {
        expect(text, `${tag}:${code}`).toContain(`DZ23_F3_FIX7A_${tag}_${code}`);
      }
      expect(text).toContain('p.proowner = v_migrator AND p.prosecdef');
    }
    expect(up).toContain("pg_catalog.strpos(p.prosrc, 'PRIVACY_RETENTION_RECORD_MISSING') > 0");
    expect(down).toContain("pg_catalog.strpos(p.prosrc, 'PRIVACY_RETENTION_RECORD_MISSING') = 0");
  });

  it('o down volta exatamente o corpo da 001700', () => {
    expect(functionBody(down)).toBe(functionBody(original));
    expect(down).not.toContain('PRIVACY_RETENTION_RECORD_MISSING\' USING');
  });
});
