import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { documentedErrorResponses } from '../api/src/plugins/openapi-access-responses.js';

/* R27 DIN-1 (estático): migração 20261228000240 e o down/, e o 409 no contrato. A prova no Postgres real fica em r27-din1-fuso.integration.test.ts. */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const NAME = '20261228000240_r27_fuso_com_mes_fechado.sql';
const code = (path: string) => readFileSync(new URL(path, scriptsDir), 'utf8').replace(/\r\n/gu, '\n').split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

describe('R27 DIN-1: migração 20261228000240 (fuso da empresa com mês fechado)', () => {
  const up = code(NAME);
  const down = code(`down/${NAME}`);
  const ordered = (sql: string, pieces: string[]) => {
    const at = pieces.map((piece) => sql.indexOf(piece));
    expect(at.every((index) => index > 0), pieces.join(' | ')).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  };

  it('bloco padrão e guarda do papel antes de mudar', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
    ordered(up, ['MIGRATION_ROLE', 'DEPENDENCY_MISSING', 'CREATE FUNCTION', 'CREATE TRIGGER', 'FUSO_FECHADO_CHECK']);
    ordered(down, ['MIGRATION_ROLE', 'DOWN_NOT_IN_TRANSACTION', 'DROP TRIGGER', 'DROP FUNCTION']);
  });

  it('confere antes de gravar, só quando o fuso muda, pela mesma trava do fechamento, sem abrir acesso nem mudar dado', () => {
    expect(up).toMatch(/BEFORE UPDATE ON public\.companies\s+FOR EACH ROW WHEN \(NEW\.timezone IS DISTINCT FROM OLD\.timezone\)/u);
    expect(up).toContain('dz23_private.fin_period_closed_through(OLD.tenant_id, OLD.id::text)');
    expect(up).toContain("SET search_path TO 'pg_catalog'");
    expect(up).toContain('FROM PUBLIC;');
    expect(up).not.toMatch(/^\s*(?:GRANT|UPDATE|DELETE|INSERT|TRUNCATE|DROP|ALTER TABLE)\b/imu);
  });

  it('o contrato da API diz o 409 da troca de fuso', () => {
    const response = documentedErrorResponses('PATCH', '/api/companies/:id/settings')[409];
    expect(JSON.stringify(response)).toContain('FINANCE_PERIOD_TIMEZONE_LOCKED');
  });
});
