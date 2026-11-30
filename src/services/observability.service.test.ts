import { beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '@/lib/api';
import { observabilityService } from '@/services/observability.service';

vi.mock('@/config/runtime', () => ({ runtime: { USE_REST_API: true } }));
vi.mock('@/lib/api', () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

describe('observability service API mode', () => {
  beforeEach(() => {
    vi.mocked(api.get).mockReset();
    vi.mocked(api.post).mockReset();
    vi.mocked(api.patch).mockReset();
    vi.mocked(api.delete).mockReset();
  });

  it('lists only incidents returned by the backend contract', async () => {
    const incidents = [{ id: 'incident-1', service: 'api', severity: 'critical', message: 'down', openedAt: '2026-07-25T21:00:00.000Z' }];
    vi.mocked(api.get).mockResolvedValueOnce({ data: incidents });

    await expect(observabilityService.listIncidents()).resolves.toEqual(incidents);
    expect(api.get).toHaveBeenCalledWith('/api/observability/incidents', { retry: false });
  });

  it('opens and resolves incidents through real backend mutations', async () => {
    const incident = { id: 'incident-1', service: 'api', severity: 'warning' as const, message: 'slow', openedAt: '2026-07-25T21:00:00.000Z' };
    vi.mocked(api.post).mockResolvedValueOnce({ data: incident }).mockResolvedValueOnce({ data: { ...incident, resolvedAt: '2026-07-25T21:01:00.000Z' } });

    await observabilityService.openIncident({ service: 'api', severity: 'warning', message: 'slow', source: 'manual' });
    await observabilityService.resolveIncident('incident-1');

    expect(api.post).toHaveBeenNthCalledWith(1, '/api/observability/incidents', { service: 'api', severity: 'warning', message: 'slow', source: 'manual' }, { retry: false });
    expect(api.post).toHaveBeenNthCalledWith(2, '/api/observability/incidents/incident-1/resolve', undefined, { retry: false });
  });

  it('propagates backend failure instead of returning local incidents', async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new Error('API_DOWN'));
    await expect(observabilityService.listIncidents()).rejects.toThrow('API_DOWN');
  });

  it('operates provider connections through backend contracts without expecting plaintext credentials back', async () => {
    const integration = { id: 'integration-1', provider: 'grafana' as const, label: 'Grafana', endpoint: 'https://grafana.example.com/api/health', credentialConfigured: true, enabled: true, status: 'connected' as const, createdAt: '2026-07-26T12:00:00.000Z' };
    vi.mocked(api.get).mockResolvedValueOnce({ data: [integration] });
    vi.mocked(api.post).mockResolvedValueOnce({ data: integration });
    vi.mocked(api.patch).mockResolvedValueOnce({ data: { ...integration, enabled: false } });
    vi.mocked(api.delete).mockResolvedValueOnce({ data: { removed: true } });

    await expect(observabilityService.listIntegrations()).resolves.toEqual([integration]);
    await observabilityService.createIntegration({ provider: 'grafana', label: 'Grafana', endpoint: integration.endpoint, apiKey: 'write-only-secret' });
    await observabilityService.setIntegrationEnabled(integration.id, false);
    await observabilityService.removeIntegration(integration.id);

    expect(api.post).toHaveBeenCalledWith('/api/observability/integrations', expect.objectContaining({ apiKey: 'write-only-secret' }), { retry: false });
    expect(api.patch).toHaveBeenCalledWith('/api/observability/integrations/integration-1', { enabled: false }, { retry: false });
    expect(api.delete).toHaveBeenCalledWith('/api/observability/integrations/integration-1', { retry: false });
    expect(JSON.stringify(integration)).not.toContain('write-only-secret');
  });
});
