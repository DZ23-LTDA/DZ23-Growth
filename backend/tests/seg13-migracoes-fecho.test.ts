import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { DELETED_RECORD_RESOURCES } from '../api/src/privacy/retention/deleted-records.js';
import { ERASURE_KINDS } from '../api/src/privacy/retention/erasure-log.js';
import { RETENTION_POLICIES } from '../api/src/privacy/retention/retention-policy.js';

/* SEG-13, estático: as migrações 20261229000600 a 20261229000640 e as suas voltas. O comportamento está nos testes com banco. */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, scripts), 'utf8').replace(/\r\n/gu, '\n');
const names = [
  '20261229000600_seg_hora_do_ultimo_codigo.sql', '20261229000610_seg_guarda_registro_excluido.sql', '20261229000620_seg_eliminacao_registro_excluido.sql',
  '20261229000630_seg_registro_de_apagamentos.sql', '20261229000640_seg_processo_guarda_emails.sql',
] as const;

describe('SEG-13: migrações do fecho', () => {
  it.each(names)('%s tem volta e segue o bloco padrão', (name) => {
    for (const sql of [read(name), read(`down/${name}`)]) {
      expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
      expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    }
  });

  it('a hora do último código entra sem reescrever linha', () => {
    const sql = read(names[0]);
    expect(sql).toMatch(/ALTER TABLE public\.user_totp ADD COLUMN last_used_at timestamp with time zone;/u);
    expect(sql).not.toMatch(/^\s*UPDATE\b/imu);
  });

  it('a classe 21 é igual ao catálogo do TypeScript, e a migração não apaga nada', () => {
    const sql = read(names[1]);
    const policy = RETENTION_POLICIES.find((entry) => entry.policyClass === 'registro_excluido')!;
    expect(sql).toContain(`('${policy.policyClass}', ${policy.classNumber}, ${policy.version}, '${policy.title}', '${policy.referenceFact}', '${policy.rule}', ${policy.amount}, `
      + `${policy.followsLinked}, ${policy.extendedHold}, '${policy.legalBasis}', '${policy.afterPeriod}', '${policy.valueOrigin}', ${policy.aValidar}, 'migracao:20261229000610')`);
    expect(sql).not.toMatch(/\b(DELETE FROM|TRUNCATE|DROP)\b/u);
  });

  it('o que pode sair de vez é a mesma lista do servidor, e só a função de um lote apaga', () => {
    const sql = read(names[2]);
    expect(sql).toContain(`c_resources CONSTANT text[] := ARRAY[${DELETED_RECORD_RESOURCES.map((resource) => `'${resource}'`).join(', ')}];`);
    expect(sql.match(/DELETE FROM public\.\w+/gu)).toEqual(['DELETE FROM public.workspace_records']);
    expect(read(`down/${names[2]}`)).not.toMatch(/\b(DELETE FROM|TRUNCATE)\b/u);
  });

  it('o registro de apagamentos aceita os mesmos tipos do servidor e só recebe linha nova', () => {
    const sql = read(names[3]);
    const kinds = /CHECK \(kind = ANY \(ARRAY\[([^\]]+)\]/u.exec(sql)![1]!;
    expect(kinds.split(',').map((kind) => kind.trim().replaceAll("'", '')).sort()).toEqual([...ERASURE_KINDS].sort());
    expect(sql).toContain('BEFORE DELETE OR UPDATE ON dz23_private.privacy_erasures');
  });

  it('a volta que perderia o que foi guardado recusa', () => {
    expect(read(`down/${names[3]}`)).toContain('DZ23_SEG_APAGAMENTOS_DOWN_DATA');
    expect(read(`down/${names[4]}`)).toContain('DZ23_SEG_EMAILS_DOWN_DATA');
  });
});
