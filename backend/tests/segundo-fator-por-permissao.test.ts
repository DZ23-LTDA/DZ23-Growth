import { describe, expect, it } from 'vitest';

import { ACCESS_ACTIONS, ACCESS_RESOURCES } from '../api/src/access-control/access.types.js';
import { SECOND_FACTOR_RULES, unclassified } from './helpers/segundo-fator-por-permissao.js';

/* DEC-90. O efeito no Postgres, permissão por permissão: segundo-fator-obrigatorio.integration.test.ts. */
describe('segundo fator por permissão', () => {
  it('toda permissão do sistema diz se exige o segundo fator ou por que não', () => {
    expect(unclassified(), 'permissão nova: se mexe com dinheiro, nota, acesso ou dado pessoal, exige; se não, escreva o motivo').toEqual([]);
    expect(Object.keys(SECOND_FACTOR_RULES).filter((resource) => !(ACCESS_RESOURCES as readonly string[]).includes(resource))).toEqual([]);
  });

  it('área nova e ação nova reprovam até serem classificadas', () => {
    expect(unclassified([...ACCESS_RESOURCES, 'payroll'])).toEqual(ACCESS_ACTIONS.map((action) => `payroll.${action}`));
    expect(unclassified(ACCESS_RESOURCES, [...ACCESS_ACTIONS, 'export'])).toEqual(ACCESS_RESOURCES.map((resource) => `${resource}.export`));
  });
});
