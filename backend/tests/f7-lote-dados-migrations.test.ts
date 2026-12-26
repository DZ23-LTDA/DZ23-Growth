import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/** F7-LOTE-IA: texto das migrações 20270101001800 e 20270101001802 e das voltas. No banco: f7-extracoes, f6-risco-troca-de-fuso e migration-cycle (.integration). */
const read = (name: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const FILES = [['20270101001800_f7_anexo_xml_da_nota.sql', 'DZ23_F7_ANEXO_XML'], ['20270101001802_f7_trilha_troca_de_fuso.sql', 'DZ23_F7_TRILHA_FUSO']] as const;

describe('F7-LOTE-IA: migrações dos dados', () => {
  it.each(FILES)('%s confere o papel, limita a espera por trava, fecha o caminho de busca e o devolve; a volta recusa fora de transação', (name, code) => {
    for (const sql of [read(name), read(`down/${name}`)]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain(`${code}_MIGRATION_ROLE:%`);
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
      expect(sql).not.toMatch(/^\s*(?:GRANT |CREATE POLICY|DROP POLICY)/mu);
      expect(sql).not.toMatch(/\bDISABLE\b/u);
    }
    expect(read(`down/${name}`)).toContain(`${code}_DOWN_NOT_IN_TRANSACTION`);
  });

  it('anexo: a volta recusa com XML anexado e repõe a lista de tipos de antes', () => {
    const before = "CHECK (mime = ANY (ARRAY['application/pdf'::text, 'image/png'::text, 'image/jpeg'::text]))";
    const down = read(`down/${FILES[0][0]}`);
    expect(read('20261203000300_f3_titulos_e_razao.sql')).toContain(before);
    expect(down).toContain(before);
    expect(down.indexOf('DOWN_COM_DADOS')).toBeLessThan(down.indexOf('ALTER TABLE'));
  });

  it('troca de fuso: a volta traz a função da 20261222000899, igual', () => {
    const body = (sql: string) => /CREATE (?:OR REPLACE )?FUNCTION (dz23_private\.companies_timezone_opening_date\(\)[\s\S]+?\$opening\$;)/u.exec(sql)?.[1];
    expect(body(read(`down/${FILES[1][0]}`))).toBe(body(read('20261222000899_f6_abertura_da_conta_no_fuso.sql')));
  });
});
