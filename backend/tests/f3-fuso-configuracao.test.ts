import { describe, expect, it } from 'vitest';

import { companySettingsAuditEvent } from '../api/src/companies/settings/company-settings.service.js';
import { normalizeCompanySettingsPatch } from '../api/src/companies/settings/company-settings.validation.js';

/*
 * F3-FUSO: o fuso de negócio entra pela configuração da empresa (PATCH /api/companies/:id/settings, `settings.edit`),
 * só como nome IANA Área/Lugar, e a troca vai para a trilha (muda "hoje", atraso e a régua da empresa).
 */
describe('F3-FUSO: fuso na configuração da empresa', () => {
  it('aceita nome IANA de fuso brasileiro', () => {
    for (const zone of ['America/Sao_Paulo', 'America/Manaus', 'America/Rio_Branco', 'America/Noronha', 'America/Cuiaba']) {
      expect(normalizeCompanySettingsPatch({ businessTimezone: zone }).businessTimezone).toBe(zone);
    }
  });

  it('recusa abreviação, deslocamento e nome inventado (com mensagem em português)', () => {
    for (const zone of ['BRT', '-03', 'UTC-3', 'America/Nao_Existe', 'america/manaus', '']) {
      expect(() => normalizeCompanySettingsPatch({ businessTimezone: zone }), zone).toThrow(/Fuso horário inválido/u);
    }
  });

  it('a troca do fuso vai para a trilha (company.settings.update com antes e depois)', () => {
    const scope = { tenantId: 't', companyId: 'c' };
    const event = companySettingsAuditEvent(scope, { ...scope, businessTimezone: 'America/Sao_Paulo' }, { ...scope, businessTimezone: 'America/Manaus' });
    expect(event).toMatchObject({ action: 'company.settings.update', summary: expect.stringContaining('businessTimezone') });
    expect(event?.before).toMatchObject({ businessTimezone: 'America/Sao_Paulo' });
    expect(event?.after).toMatchObject({ businessTimezone: 'America/Manaus' });
  });
});
