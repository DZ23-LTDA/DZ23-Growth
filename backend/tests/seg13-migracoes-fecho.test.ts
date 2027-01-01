import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { DELETED_RECORD_RESOURCES } from '../api/src/privacy/retention/deleted-records.js';
import { ERASURE_KINDS } from '../api/src/privacy/retention/erasure-log.js';
import { RETENTION_POLICIES } from '../api/src/privacy/retention/retention-policy.js';

/* SEG-13, estático: as migrações 20261229000600 a 20261229000710, a 20261229000800 e as suas voltas. O comportamento está nos testes com banco. */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, scripts), 'utf8').replace(/\r\n/gu, '\n');
const names = [
  '20261229000600_seg_hora_do_ultimo_codigo.sql', '20261229000610_seg_guarda_registro_excluido.sql', '20261229000620_seg_eliminacao_registro_excluido.sql',
  '20261229000630_seg_registro_de_apagamentos.sql', '20261229000640_seg_processo_guarda_emails.sql', '20261229000650_seg_apagamento_sem_empresa.sql',
  '20261229000660_seg_origem_do_registro.sql', '20261229000670_seg_confirmacao_da_eliminacao.sql', '20261229000680_seg_troca_de_numero_desfeita.sql',
  '20261229000690_seg_registro_de_apagamentos_sequencia.sql', '20261229000700_seg_midia_da_sofia.sql',
  '20261229000710_seg_estado_da_recuperacao.sql',
  '20261229000800_seg_hora_do_ultimo_codigo_da_conta.sql',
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
    for (const [name, table] of [[names[0], 'user_totp'], [names[12], 'account_recovery_codes']] as const) {
      expect(read(name)).toContain(`ALTER TABLE public.${table} ADD COLUMN last_used_at timestamp with time zone;`);
      expect(read(name)).not.toMatch(/^\s*UPDATE\b/imu);
    }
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

  it('a volta do apagamento sem empresa devolve a função da migração do registro, igual', () => {
    const body = (sql: string) => /AS \$note\$([\s\S]+?)\$note\$;/u.exec(sql)![1]!;
    expect(body(read(`down/${names[5]}`))).toBe(body(read(names[3])));
    expect(body(read(names[5]))).not.toBe(body(read(names[3])));
  });

  it('a volta que perderia o que foi guardado recusa', () => {
    expect(read(`down/${names[3]}`)).toContain('DZ23_SEG_APAGAMENTOS_DOWN_DATA');
    expect(read(`down/${names[4]}`)).toContain('DZ23_SEG_EMAILS_DOWN_DATA');
  });

  it('a confirmação da eliminação nasce desligada, e nenhuma migração a liga', () => {
    const sql = read(names[7]);
    expect(sql).toContain('INSERT INTO dz23_private.privacy_purge_confirmation DEFAULT VALUES;');
    for (const column of ['real_mode', 'matrix_ratified']) expect(sql).toContain(`${column} boolean DEFAULT false NOT NULL`);
    expect(sql).not.toMatch(/UPDATE dz23_private\.privacy_purge_confirmation/u);
  });
});
