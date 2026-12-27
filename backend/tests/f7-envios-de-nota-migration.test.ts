import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { CHARGE_SEND_KINDS, FISCAL_SEND_KINDS } from '../api/src/outside-sends/outside-sends.js';

/* F7-FILA-EXTERNA, bloco b (estático): 20270101001850_f7_envios_de_nota.sql e a volta. O comportamento no banco: f7-fila-eventos-nota.integration.test.ts. */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, scripts), 'utf8').replace(/\r\n/gu, '\n');
const NAME = '20270101001850_f7_envios_de_nota.sql';
const up = read(NAME);
const down = read(`down/${NAME}`);
const kindsIn = (sql: string) => /outside_sends_kind_check CHECK \(kind = ANY \(ARRAY\[([^\]]+)\]/u.exec(sql)![1]!.match(/'(\w+)'/gu)!.map((kind) => kind.slice(1, -1));

describe('F7-FILA-EXTERNA: migração 20270101001850 (envios de nota)', () => {
  it('bloco padrão na ida e na volta', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql).toContain("RAISE EXCEPTION 'DZ23_F7_ENVNOTA_MIGRATION_ROLE:%'");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
  });

  it('os tipos do banco são os do código, e a volta devolve a lista da 001840', () => {
    expect(kindsIn(up)).toEqual([...CHARGE_SEND_KINDS, ...FISCAL_SEND_KINDS]);
    expect(kindsIn(down)).toEqual(kindsIn(read('20270101001840_f7_envios_para_fora.sql')));
  });

  it('não mexe em acesso, função, política nem dado: só na lista de tipos', () => {
    for (const sql of [up, down]) expect(sql.replace(/--[^\n]*/gu, '')).not.toMatch(/\b(GRANT|REVOKE|CREATE|POLICY|DROP TABLE|DROP FUNCTION|DELETE|UPDATE|INSERT|TRUNCATE)\b/u);
  });

  it('a volta recusa fora de transação e com evento de nota gravado', () => {
    expect(down).toContain('DZ23_F7_ENVNOTA_DOWN_NOT_IN_TRANSACTION');
    expect(down).toContain('DZ23_F7_ENVNOTA_DOWN_COM_DADOS');
  });
});