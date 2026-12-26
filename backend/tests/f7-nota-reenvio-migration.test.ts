import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { fiscalTransitionPairs } from '../api/src/fiscal/issuance/state-machine.js';

/* F7-K4I: migração 20270101001835 (teste estático; o efeito no banco fica em f4-contingencia.integration.test.ts). */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20270101001835_f7_nota_reenvio.sql';
const read = (path: string) => { const url = new URL(path, scripts); return existsSync(url) ? readFileSync(url, 'utf8').replace(/\r\n/gu, '\n') : ''; };
const guardOf = (sql: string) => { const from = sql.indexOf('CREATE OR REPLACE FUNCTION dz23_private.f4_fiscal_document_guard()'); return from < 0 ? '' : sql.slice(from, sql.indexOf('$guard$;', from)); };
const up = read(name);
const down = read(`down/${name}`);
const current = guardOf(read('20261210001320_f4_contingencia.sql'));

describe('F7-K4I: migração do reenvio da nota (estático)', () => {
  it('o gatilho tem exatamente os pares da máquina de estados', () => {
    const pairs = /v_transitions constant text\[\] := ARRAY\[([^\]]+)\]/u.exec(guardOf(up))![1]!.match(/[a-z_]+>[a-z_]+/gu)!;
    expect([...pairs].sort()).toEqual(fiscalTransitionPairs().map((pair) => pair.join('>')).sort());
  });

  it('a volta é o texto vigente, sem tirar nem pôr', () => {
    expect(current).not.toBe('');
    expect(guardOf(down)).toBe(current);
  });

  it('a volta só roda numa transação', () => { expect(down).toContain('DZ23_F7_NOTA_REENVIO_DOWN_NOT_IN_TRANSACTION'); });

  it('fora as linhas do reenvio, o gatilho é o vigente: nenhuma outra recusa sai', () => {
    const errors = (sql: string) => sql.match(/RAISE EXCEPTION '[^']+'/gu);
    expect(errors(guardOf(up))).toEqual(errors(current));
    const [before, after] = [current, guardOf(up)].map((sql) => sql.slice(sql.indexOf("RAISE EXCEPTION 'FISCAL_DOCUMENT_IMMUTABLE'")));
    expect(after).toBe(before);
  });

  it('a identidade da nota não entra na lista do que o reenvio troca', () => {
    const list = /v_content constant text\[\] := ARRAY\[([^\]]+)\]/u.exec(up)![1]!.match(/[a-z_]+/gu)!;
    for (const fixed of ['id', 'tenant_id', 'company_id', 'reference', 'attempt', 'type', 'purpose', 'origin_kind', 'origin_id', 'establishment_id', 'provider_id', 'environment', 'authority', 'replaces_reference', 'replaces_document_id', 'model_version', 'created_by', 'issue_idempotency_key_hash']) {
      expect(list).not.toContain(fixed);
    }
  });

  it('papel, dono e privilégio: só o migrador, sem EXECUTE para todos', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain('DZ23_F7_NOTA_REENVIO_');
      expect(sql).toContain('ALTER FUNCTION dz23_private.f4_fiscal_document_guard() OWNER TO dz23_migrator;');
      expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.f4_fiscal_document_guard() FROM PUBLIC;');
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
  });
});
