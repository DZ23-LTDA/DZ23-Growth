import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { reportDefinitionSchema } from '../api/src/reports/builder/definition.schema.js';
import { COMPARISON_MODES } from '../shared/src/report-compare.js';

/*
 * FIX-F6-W2 (auditoria da onda 2, Codex B): o brief da F6 proíbe `as unknown as` novo em código de produção. O schema
 * do construtor forçava a lista de comparações com esse cast duplo justamente na validação da entrada do usuário. A
 * varredura cobre `backend/api/src/reports/**` (produção da F6); a lista fechada de comparações continua a mesma.
 */
const REPORTS_DIR = fileURLToPath(new URL('../api/src/reports/', import.meta.url));

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return tsFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

describe('produção dos relatórios sem cast duplo (FIX-F6-W2)', () => {
  it('nenhum `as unknown as` em backend/api/src/reports/**', () => {
    const offenders = tsFiles(REPORTS_DIR).flatMap((file) => readFileSync(file, 'utf8').split('\n')
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => /\bas\s+unknown\s+as\b/u.test(line))
      .map(({ index }) => `${relative(REPORTS_DIR, file).replaceAll('\\', '/')}:${index + 1}`));
    expect(offenders).toEqual([]);
  });

  it('a comparação da definição aceita exatamente COMPARISON_MODES, com padrão "nenhuma"', () => {
    const base = { dataset: 'compras_recebimentos', measures: ['valor_recebido'], period: { preset: 'mes_atual' } };
    for (const mode of COMPARISON_MODES) {
      expect(reportDefinitionSchema.safeParse({ ...base, comparison: mode }).success).toBe(true);
    }
    expect(reportDefinitionSchema.safeParse({ ...base, comparison: 'semana_anterior' }).success).toBe(false);
    const parsed = reportDefinitionSchema.parse(base);
    expect(parsed.comparison).toBe('nenhuma');
  });
});
