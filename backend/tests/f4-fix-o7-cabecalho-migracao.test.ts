import { readdirSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F4-FIX-O7 (item 5c): o cabeçalho de uma migração descreve o que ela faz. Migração da F4 que diz "não cria ... função" e
 * tem CREATE [OR REPLACE] FUNCTION precisa de uma ERRATA num cabeçalho de migração posterior — o arquivo já aplicado não é
 * editado, porque o checksum do motor (`schema_migrations`) cobre o texto inteiro, comentário incluído.
 */
const dir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const files = readdirSync(dir).filter((name) => /^20261210\d+_.*\.sql$/u.test(name)).sort();
const header = (name: string) => readFileSync(new URL(name, dir), 'utf8').split(/\r?\n/u).filter((line) => line.startsWith('--')).join('\n');

describe('F4-FIX-O7: cabeçalho das migrações da F4 não nega a função que a migração cria', () => {
  it('migração que diz "nem função" e cria função tem errata numa migração posterior', () => {
    const offenders = files.filter((name) => {
      const text = readFileSync(new URL(name, dir), 'utf8');
      return /nem\s+(--\s*)?função/iu.test(header(name).split('\n').slice(0, 30).join('\n')) && /CREATE (OR REPLACE )?FUNCTION/u.test(text);
    });
    expect(offenders).toEqual(['20261210001300_f4_evento_contabil_fiscal.sql']);
    for (const name of offenders) {
      const later = files.filter((file) => file > name).map(header).join('\n');
      expect(later, name).toMatch(new RegExp(`Errata[^\\n]*\\n?[^\\n]*${name.replace('.', '\\.')}`, 'u'));
    }
  });
});