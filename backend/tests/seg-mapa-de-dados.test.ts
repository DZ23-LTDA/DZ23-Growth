import { describe, expect, it } from 'vitest';

import { buildPersonalDataMap, classifyColumn } from '../api/src/privacy/data-map/personal-data-map.js';

const column = (table: string, name: string, type = 'text') => ({ table, column: name, type });

describe('mapa de dados pessoais', () => {
  it('coluna de texto com nome novo pede decisão, e não entra calada', () => {
    const map = buildPersonalDataMap([column('parties', 'apelido_da_pessoa'), column('parties', 'name'), column('parties', 'score', 'bigint')]);
    expect(map.undecided).toEqual(['parties.apelido_da_pessoa']);
    expect(map.markdown).not.toContain('apelido_da_pessoa');
  });

  it('tabela nova com dado de pessoa pede finalidade', () => {
    expect(buildPersonalDataMap([column('tabela_nova', 'email'), column('tabela_nova', 'id', 'uuid')]).withoutArea).toEqual(['tabela_nova']);
    expect(buildPersonalDataMap([column('tabela_nova', 'id', 'uuid')]).withoutArea).toEqual([]);
  });

  it('o mesmo nome muda de sentido conforme a tabela', () => {
    expect(classifyColumn(column('parties', 'name'))).toBe('identificacao');
    expect(classifyColumn(column('inbox_labels', 'name'))).toBe('tecnica');
    expect(classifyColumn(column('party_addresses', 'state'))).toBe('endereco');
    expect(classifyColumn(column('fiscal_number_voids', 'state'))).toBe('tecnica');
    expect(classifyColumn(column('pos_sales', 'canceled_by'))).toBe('equipe');
    expect(classifyColumn(column('auth_login_attempts', 'ip_hash'))).toBe('acesso');
  });

  it('a ordem das colunas no banco não muda o arquivo', () => {
    const columns = [column('parties', 'name'), column('inbox_contacts', 'phone'), column('parties', 'email'), column('users', 'email')];
    expect(buildPersonalDataMap([...columns].reverse()).markdown).toBe(buildPersonalDataMap(columns).markdown);
  });
});
