import { describe, expect, it } from 'vitest';

import { normalizeCompanySettingsPatch } from '../api/src/companies/settings/company-settings.validation.js';
import { completeOperationalOnboardingSchema } from '../api/src/routes/onboarding/onboarding.schemas.js';

describe('company settings validation', () => {
  it('accepts the recent-first inbox ordering persisted by the frontend', () => {
    expect(normalizeCompanySettingsPatch({
      serviceSettings: {
        hours: {},
        timezone: 'America/Sao_Paulo',
        autoAssign: 'round-robin',
        queueOrder: 'recent',
        sla: {},
        awayMessage: '',
        autoReplyOutside: true,
        autoReplyFirstContact: false,
        firstContactMessage: '',
        sectors: [],
        channels: [],
        density: 'cozy',
        showPreview: true,
        showSlaBadges: true,
        macros: [],
      },
    }).serviceSettings?.queueOrder).toBe('recent');
  });

  // F1-FIX1 item 4: CNPJ alfanumérico (IN RFB 2.229/2024) no servidor, pela regra única de backend/shared.
  it.each([
    ['numérico com máscara', '11.222.333/0001-81', '11.222.333/0001-81'],
    ['numérico sem máscara', '11222333000181', '11.222.333/0001-81'],
    ['alfanumérico com máscara', '12.ABC.345/01DE-35', '12.ABC.345/01DE-35'],
    ['alfanumérico em minúsculas e sem máscara', '12abc34501de35', '12.ABC.345/01DE-35'],
  ])('aceita CNPJ %s e grava com a máscara padrão', (_label, input, stored) => {
    expect(normalizeCompanySettingsPatch({ cnpj: input }).cnpj).toBe(stored);
  });

  it.each([
    ['dígito verificador errado', '12.345.678/0001-90'],
    ['alfanumérico com DV errado', '12.ABC.345/01DE-36'],
    ['letra no DV', '12ABC34501DEAB'],
    ['curto', '1122233300018'],
  ])('recusa CNPJ com %s', (_label, input) => {
    expect(() => normalizeCompanySettingsPatch({ cnpj: input })).toThrow();
  });

  it('string vazia continua limpando o CNPJ', () => {
    expect(normalizeCompanySettingsPatch({ cnpj: '' }).cnpj).toBeUndefined();
  });

  it('onboarding segue a mesma regra: aceita alfanumérico, recusa DV errado', () => {
    const base = { companyName: 'Loja Teste', settings: {}, requestedModules: [], wantsSofia: false, attendance: 'humano', hours: 'Seg-Sex 9h-18h' };
    const accepted = completeOperationalOnboardingSchema.safeParse({ ...base, settings: { cnpj: '12abc34501de35' } });
    expect(accepted.success && accepted.data.settings.cnpj).toBe('12.ABC.345/01DE-35');
    expect(completeOperationalOnboardingSchema.safeParse({ ...base, settings: { cnpj: '12.345.678/0001-90' } }).success).toBe(false);
  });
});
