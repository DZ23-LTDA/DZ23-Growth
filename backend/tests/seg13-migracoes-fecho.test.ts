import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { DELETED_RECORD_RESOURCES } from '../api/src/privacy/retention/deleted-records.js';
import { ACCESS_KINDS, ERASURE_KINDS } from '../api/src/privacy/retention/erasure-log.js';
import { RETENTION_POLICIES } from '../api/src/privacy/retention/retention-policy.js';

/* SEG-13, estático: as migrações 20261229000600 a 20261229000710, a 20261229000800, a 20261229000900, a 20261229000910, a 20261229000920, a 20261229000930, a 20261229000940, a 20261229000960 e as suas voltas. O comportamento está nos testes com banco. */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, scripts), 'utf8').replace(/\r\n/gu, '\n');
const names = [
  '20261229000600_seg_hora_do_ultimo_codigo.sql', '20261229000610_seg_guarda_registro_excluido.sql', '20261229000620_seg_eliminacao_registro_excluido.sql',
  '20261229000630_seg_registro_de_apagamentos.sql', '20261229000640_seg_processo_guarda_emails.sql', '20261229000650_seg_apagamento_sem_empresa.sql',
  '20261229000660_seg_origem_do_registro.sql', '20261229000670_seg_confirmacao_da_eliminacao.sql', '20261229000680_seg_troca_de_numero_desfeita.sql',
  '20261229000690_seg_registro_de_apagamentos_sequencia.sql', '20261229000700_seg_midia_da_sofia.sql',
  '20261229000710_seg_estado_da_recuperacao.sql',
  '20261229000800_seg_hora_do_ultimo_codigo_da_conta.sql',
  '20261229000900_seg_eliminacao_texto_da_equipe.sql', '20261229000910_seg_registro_de_acessos.sql',
  '20261229000920_seg_preco_de_origem_do_contrato.sql', '20261229000930_seg_dia_do_aparelho_a_conferir.sql',
  '20261229000940_seg_chave_de_api_espera_o_dono.sql', '20261229000960_seg_registro_de_papeis.sql',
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

  it('o texto antigo da equipe só sai pela função de um lote, nunca na migração nem na volta', () => {
    const sql = read(names[13]);
    expect(sql.match(/DELETE FROM [\w.]+/gu)).toEqual(['DELETE FROM dz23_private.seg_team_chat_texts']);
    expect(sql.indexOf('DELETE FROM')).toBeGreaterThan(sql.indexOf('AS $purge$'));
    expect(read(`down/${names[13]}`)).not.toMatch(/\b(DELETE FROM|TRUNCATE)\b/u);
  });

  it('o registro de apagamentos aceita os mesmos tipos do servidor e só recebe linha nova', () => {
    const sql = read(names[3]);
    const latest = read(names[18]);
    const kinds = /CHECK \(kind = ANY \(ARRAY\[([^\]]+)\]/u.exec(latest)![1]!;
    expect(kinds.split(',').map((kind) => kind.trim().replaceAll("'", '')).sort()).toEqual([...ERASURE_KINDS].sort());
    expect(sql).toContain('BEFORE DELETE OR UPDATE ON dz23_private.privacy_erasures');
    // O que pode acontecer mais de uma vez com a mesma pessoa é a mesma lista dos dois lados, e só a hora separa uma vez da outra.
    for (const list of latest.match(/WHERE \(kind (?:<> ALL|= ANY) \(ARRAY\[([^\]]+)\]/gu)!) expect(list).toContain(ACCESS_KINDS.map((kind) => `'${kind}'`).join(', '));
  });

  it('a troca de senha e o vínculo são anotados sem nada que revele a senha, e a volta devolve a função que havia', () => {
    const sql = read(names[14]);
    expect(sql.match(/INSERT INTO [\s\S]*?;/gu)!.join('\n')).not.toMatch(/password|hash|email|role/iu);
    const note = (text: string) => /CREATE OR REPLACE FUNCTION dz23_private\.note_privacy_erasure\(\)[\s\S]*?\$note\$;/u.exec(text)![0];
    expect(note(read(`down/${names[14]}`))).toBe(note(read(names[5])));
    expect(note(sql).replace('ON CONFLICT DO NOTHING', 'ON CONFLICT (kind, subject_id) DO NOTHING')).toBe(note(read(names[5])));
  });

  it('a volta do apagamento sem empresa devolve a função da migração do registro, igual', () => {
    const body = (sql: string) => /AS \$note\$([\s\S]+?)\$note\$;/u.exec(sql)![1]!;
    expect(body(read(`down/${names[5]}`))).toBe(body(read(names[3])));
    expect(body(read(names[5]))).not.toBe(body(read(names[3])));
  });

  it('a troca de papel, de perfil e de aplicativo é anotada só com o identificador e a hora, e a volta devolve a lista que havia', () => {
    const sql = read(names[18]);
    for (const [, columns] of sql.matchAll(/INSERT INTO dz23_private\.privacy_erasures \(([^)]+)\)/gu)) expect(columns).toBe('kind, tenant_id, company_id, subject_id, digest, erased_at');
    expect(sql).not.toMatch(/secret_encrypted|recovery_codes/u);
    const lists = (text: string) => text.match(/ARRAY\['(?:registro|senha)'[^\]]*\]/gu);
    expect(lists(read(`down/${names[18]}`))).toEqual(lists(read(names[14])));
  });

  it('a guarda da venda sem internet só ganha a passagem para a conferência, e a volta devolve a que havia', () => {
    const guard = (text: string) => /CREATE OR REPLACE FUNCTION dz23_private\.f5_pos_offline_sales_guard\(\)[\s\S]*?\$segalc_guard\$;/u.exec(text)![0];
    const before = guard(read('20261229000240_seg_motivo_da_decisao_na_anonimizacao.sql'));
    expect(guard(read(`down/${names[16]}`))).toBe(before);
    const lines = new Set(before.split('\n'));
    const added = guard(read(names[16])).split('\n').filter((line) => !lines.has(line)).join('\n');
    expect(added.match(/:=|RAISE/gu)).toHaveLength(2);
    expect(added).toContain("IF OLD.approval_state IS NULL AND NEW.approval_state = 'pendente' AND OLD.sale_id IS NOT NULL AND NOT resolution_changed");
    expect(added).toContain('NEW.approval_diff_cents := 0;');
  });

  it('a volta que perderia o que foi guardado recusa', () => {
    expect(read(`down/${names[3]}`)).toContain('DZ23_SEG_APAGAMENTOS_DOWN_DATA');
    expect(read(`down/${names[4]}`)).toContain('DZ23_SEG_EMAILS_DOWN_DATA');
    expect(read(`down/${names[15]}`)).toContain('DZ23_SEG_PRECO_ORIGEM_DOWN_DATA');
    expect(read(`down/${names[17]}`)).toContain('DZ23_SEG_CHAVE_DOWN_DATA');
    expect(read(`down/${names[18]}`)).toContain('DZ23_SEG_PAPEIS_DOWN_DATA');
  });

  it('a confirmação da eliminação nasce desligada, e nenhuma migração a liga', () => {
    const sql = read(names[7]);
    expect(sql).toContain('INSERT INTO dz23_private.privacy_purge_confirmation DEFAULT VALUES;');
    for (const column of ['real_mode', 'matrix_ratified']) expect(sql).toContain(`${column} boolean DEFAULT false NOT NULL`);
    expect(sql).not.toMatch(/UPDATE dz23_private\.privacy_purge_confirmation/u);
  });
});
