import { describe, expect, it } from 'vitest';

import { normalizeCompanySettingsPatch } from '../api/src/companies/settings/company-settings.validation.js';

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
});
