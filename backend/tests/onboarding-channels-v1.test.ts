import { describe, expect, it } from 'vitest';

import { completeOperationalOnboardingSchema } from '../api/src/routes/onboarding/onboarding.schemas.js';

// F0-B7 (auditoria da B6, DEC-44): a caixa de entrada da v1 só atende por WhatsApp e chat web. O
// onboarding não oferece mais "Telefone" como canal de atendimento.
const base = {
  companyName: 'Empresa Real',
  businessType: 'servicos',
  settings: {},
  requestedModules: [],
  wantsSofia: false,
  attendance: 'humano',
  hours: 'Seg-Sex 09h-18h',
};

describe('canais do onboarding operacional (F0-B7)', () => {
  it('aceita WhatsApp e Chat', () => {
    expect(completeOperationalOnboardingSchema.safeParse({ ...base, channels: ['WhatsApp', 'Chat'] }).success).toBe(true);
  });

  it('recusa Telefone (não é canal da v1)', () => {
    const parsed = completeOperationalOnboardingSchema.safeParse({ ...base, channels: ['Telefone'] });
    expect(parsed.success).toBe(false);
  });
});
