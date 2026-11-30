import { describe, expect, it } from 'vitest';

import { deriveAutomationCapabilities, usableOAuthGrantProviders } from '../api/src/plugins/public-automations.js';

describe('automation capability discovery', () => {
  it('recognizes the canonical provider ids stored by the Integrator', () => {
    const capabilities = deriveAutomationCapabilities({
      enabled: new Set(),
      providers: new Set(['meta_whatsapp']),
      oauthProviders: new Set(['google_workspace']),
      hasActiveChannelRoute: false,
      schedulerEnabled: true,
    });

    expect(capabilities).toEqual(expect.arrayContaining(['crm', 'finance', 'messaging', 'calendar', 'scheduler']));
  });

  it('recognizes Evolution messaging and the documents module', () => {
    const capabilities = deriveAutomationCapabilities({
      enabled: new Set(['documents']),
      providers: new Set(['evolution']),
      oauthProviders: new Set(),
      hasActiveChannelRoute: false,
      schedulerEnabled: false,
    });

    expect(capabilities).toEqual(expect.arrayContaining(['documents', 'messaging']));
    expect(capabilities).not.toContain('calendar');
    expect(capabilities).not.toContain('scheduler');
  });

  it('ignores retired providers stored before the v1 cleanup', () => {
    const capabilities = deriveAutomationCapabilities({
      enabled: new Set(),
      providers: new Set(['hubspot', 'slack']),
      oauthProviders: new Set(['google_calendar', 'notion']),
      hasActiveChannelRoute: false,
      schedulerEnabled: false,
    });

    expect([...capabilities].sort()).toEqual(['crm', 'finance']);
  });

  it('grants no capability for modules outside the core', () => {
    const capabilities = deriveAutomationCapabilities({
      enabled: new Set(['inventory', 'unknown-module']),
      providers: new Set(),
      oauthProviders: new Set(),
      hasActiveChannelRoute: false,
      schedulerEnabled: true,
    });

    expect([...capabilities].sort()).toEqual(['crm', 'finance', 'inventory', 'scheduler']);
  });
});

describe('OAuth grants usados na descoberta de capacidades', () => {
  // O repositório grava o grant como 'active' (IntegrationOAuthGrantStatus); 'connected' é o status
  // das conexões por credencial e nunca aparece num grant.
  it('detecta a agenda Google conectada por OAuth (grant ativo)', () => {
    const oauthProviders = usableOAuthGrantProviders([
      { providerId: 'google_workspace', status: 'active', revokedAt: null },
    ]);
    expect([...oauthProviders]).toEqual(['google_workspace']);
    expect(deriveAutomationCapabilities({
      enabled: new Set(),
      providers: new Set(),
      oauthProviders,
      hasActiveChannelRoute: false,
      schedulerEnabled: false,
    })).toContain('calendar');
  });

  it.each(['error', 'revoked'])('ignora grant com status %s', (status) => {
    expect([...usableOAuthGrantProviders([{ providerId: 'google_workspace', status, revokedAt: null }])]).toEqual([]);
  });

  it('ignora grant revogado mesmo com status ativo', () => {
    expect([...usableOAuthGrantProviders([{ providerId: 'google_workspace', status: 'active', revokedAt: new Date() }])]).toEqual([]);
  });
});
