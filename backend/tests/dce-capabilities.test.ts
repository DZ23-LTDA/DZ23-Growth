import { describe, expect, it } from 'vitest';

import {
  assertDceRoleCredentialed,
  dceRoleStatus,
  dceRolesFromCapabilitiesItem,
  pendingDceRoleCapabilities,
  staticDceRoleCapabilities,
} from '../api/src/fiscal/dce/dce-capabilities.js';
import { fiscalReferenceMunicipalityNames } from '../api/src/fiscal/dce/dce-data.js';
import { DCE_CREDENTIAL_STEPS, DCE_EMITTER_ROLES, DCE_TP_EMIT, DceError } from '../api/src/fiscal/dce/dce.types.js';

/*
 * F4-M4: papel credenciado pelo open_notas_br (Manual DC-e Anexo III; ONB-181) e nome do município pela tabela oficial.
 * O campo `papeis` do item `dce` de `/v2/capacidades` é a forma que o DZ23 espera (pendência com o contrato do provedor).
 */
const SCOPE = { tenantId: 't', companyId: 'c' };

describe('F4-M4: credenciamento do papel da DC-e', () => {
  it('lê os papéis do item dce de /v2/capacidades; ausente ou fora da forma = o provedor não informou', () => {
    expect(dceRolesFromCapabilitiesItem({ modelo: 'dce', motor: true, papeis: ['marketplace', 'emissao_propria'] })).toEqual(['marketplace', 'proprio']);
    expect(dceRolesFromCapabilitiesItem({ modelo: 'dce', papeis: ['transportadora', 'fisco', 'ect', 7] })).toEqual(['transportadora']);
    expect(dceRolesFromCapabilitiesItem({ modelo: 'dce', papeis: [] })).toEqual([]);
    expect(dceRolesFromCapabilitiesItem({ modelo: 'dce' })).toBeNull();
    expect(dceRolesFromCapabilitiesItem({ papeis: 'marketplace' })).toBeNull();
    expect(dceRolesFromCapabilitiesItem(null)).toBeNull();
    expect(dceRolesFromCapabilitiesItem([])).toBeNull();
  });

  it('status por papel: true, false (informou e não tem) e null (não informou); padrão = pendente', async () => {
    expect(await dceRoleStatus(staticDceRoleCapabilities(['marketplace']), SCOPE, 'e', 'marketplace')).toBe(true);
    expect(await dceRoleStatus(staticDceRoleCapabilities(['marketplace']), SCOPE, 'e', 'proprio')).toBe(false);
    expect(await dceRoleStatus(pendingDceRoleCapabilities, SCOPE, 'e', 'marketplace')).toBeNull();
  });

  it('papel sem credenciamento → 409 FISCAL_CAPABILITY_UNAVAILABLE com o passo de cada papel; credenciado passa', async () => {
    for (const role of DCE_EMITTER_ROLES) {
      const error = await assertDceRoleCredentialed(pendingDceRoleCapabilities, SCOPE, 'e', role).then(() => null, (failure: unknown) => failure as DceError);
      expect(error).toBeInstanceOf(DceError);
      expect(error).toMatchObject({ code: 'FISCAL_CAPABILITY_UNAVAILABLE', statusCode: 409, details: { role, step: DCE_CREDENTIAL_STEPS[role] } });
      expect(error?.message).toContain('Credenciamento da DC-e pendente');
      await expect(assertDceRoleCredentialed(staticDceRoleCapabilities([role]), SCOPE, 'e', role)).resolves.toBeUndefined();
    }
  });

  it('tpEmit por papel segue o Anexo I B08a (1 marketplace, 2 emissor próprio, 3 transportadora)', () => {
    expect(DCE_TP_EMIT).toEqual({ marketplace: '1', proprio: '2', transportadora: '3' });
  });

  it('nome do município pela tabela oficial ibge_municipio; sem a tabela ou sem o código, null', async () => {
    const calls: unknown[] = [];
    const names = fiscalReferenceMunicipalityNames({
      lookup: async (scope, input) => {
        calls.push([scope, input]);
        if (input.code === '5208707') return { description: '  Goiânia ' };
        if (input.code === '0000000') return { description: '   ' };
        throw new Error('FISCAL_CODE_NOT_FOUND');
      },
    });
    expect(await names.nameOf(SCOPE, '5208707', '2026-12-10')).toBe('Goiânia');
    expect(await names.nameOf(SCOPE, '1234567', '2026-12-10')).toBeNull();
    expect(await names.nameOf(SCOPE, '0000000', '2026-12-10')).toBeNull();
    expect(calls[0]).toEqual([{ tenantId: 't' }, { type: 'ibge_municipio', code: '5208707', on: '2026-12-10' }]);
  });
});