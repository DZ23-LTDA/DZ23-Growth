import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/*
 * FIX-O9 (item 21): `pg_catalog.has_table_privilege(papel, tabela, 'SELECT,INSERT')` é verdadeiro com QUALQUER um dos
 * privilégios da lista — exigir privilégio assim deixa passar a falta de um deles (achado da 20261210001401 e das que a
 * 20261210001420 refez). Daqui para a frente toda migração confere UM privilégio por chamada. As migrações já gravadas até a
 * 20261210001440 não são editadas (checksum do motor) e ficam fora do vigia; as conferências delas foram refeitas na 001420 e
 * na 001450.
 */
const scriptsDir = fileURLToPath(new URL('../api/src/database/migration/scripts/', import.meta.url));
const LAST_FROZEN = '20261210001440';
const COMMA_LIST = /has_table_privilege\s*\([^;]*?'[A-Z]+\s*,\s*[A-Z][A-Z, ]*'/giu;

const sqlFiles = (dir: string) => readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith('.sql')).map((entry) => entry.name);

describe('FIX-O9 (21): vigia de privilégio em lista nas migrações novas', () => {
  it('nenhuma migração depois da 20261210001440 (nem o down dela) usa has_table_privilege com lista separada por vírgula', () => {
    const files = [...sqlFiles(scriptsDir).map((name) => name), ...sqlFiles(`${scriptsDir}down/`).map((name) => `down/${name}`)]
      .filter((path) => path.replace(/^down\//u, '').slice(0, 14) > LAST_FROZEN);
    expect(files).toContain('20261210001450_f4_conferencia_gatilhos_autoria.sql');
    const offenders = files.flatMap((path) => {
      const source = readFileSync(`${scriptsDir}${path}`, 'utf8');
      return [...source.matchAll(COMMA_LIST)].map((match) => `${path}: ${match[0].replace(/\s+/gu, ' ').slice(0, 120)}`);
    });
    expect(offenders).toEqual([]);
  });

  it('o vigia pega a forma proibida (e não acusa a forma certa)', () => {
    const wrong = "IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'SELECT,INSERT') THEN";
    const right = "IF NOT pg_catalog.has_table_privilege('dz23_app', v_table, v_privilege) OR NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'INSERT') THEN";
    expect([...wrong.matchAll(COMMA_LIST)]).toHaveLength(1);
    expect([...right.matchAll(COMMA_LIST)]).toHaveLength(0);
    // E a migração que originou o achado é pega pelo padrão (só não entra no vigia por estar congelada).
    expect(readFileSync(`${scriptsDir}20261210001401_f4_nfgas.sql`, 'utf8').match(COMMA_LIST)?.length ?? 0).toBeGreaterThan(0);
  });
});
