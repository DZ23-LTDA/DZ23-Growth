import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/* R27 (R-R27-B6-04), estático: a migração só alarga a regra do total e a volta recusa quando há dado. A prova no Postgres real fica em r27-ajuste-de-centavo.integration.test.ts. */
const NAME = '20261228000330_r27_ajuste_de_centavo.sql';
const read = (path: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${path}`, import.meta.url), 'utf8').replace(/\r\n/gu, '\n')
  .split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

describe('migração 20261228000330 (ajuste de centavo)', () => {
  const up = read(NAME);
  const down = read(`down/${NAME}`);

  it('bloco padrão e guarda do papel antes de mudar; não toca em linha gravada', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql.indexOf('DZ23_R27_AJUSTE_DE_CENTAVO_MIGRATION_ROLE')).toBeGreaterThan(-1);
      expect(sql.indexOf('DZ23_R27_AJUSTE_DE_CENTAVO_MIGRATION_ROLE')).toBeLessThan(sql.search(/^\s*ALTER TABLE/mu));
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
      expect(sql).not.toMatch(/^\s*(?:UPDATE|DELETE|TRUNCATE)\b/imu);
      expect(sql).not.toMatch(/DISABLE TRIGGER|NO FORCE|NOT VALID/iu);
    }
  });

  it('aceita até 3.000 centavos a menos em qualquer documento de Vendas; a volta recusa quando há dado que a regra antiga não aceita', () => {
    expect(up.replace(/\s+/gu, ' ')).toContain("CHECK (taxes_on_top_cents <= 99999999999999 AND (taxes_on_top_cents >= 0 OR (taxes_on_top_cents >= -3000 AND origin <> 'pdv'::text)));");
    expect(down).toContain("taxes_on_top_cents < 0 AND kind <> 'venda'");
    expect(down).toContain("taxes_on_top_cents >= -3000 AND kind = 'venda'::text AND origin <> 'pdv'::text)");
    expect(down.indexOf('DOWN_COM_DADOS')).toBeLessThan(down.indexOf('ALTER TABLE'));
    expect(down.indexOf('DOWN_NOT_IN_TRANSACTION')).toBeLessThan(down.indexOf('LOCK TABLE'));
  });
});