import { beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '@/lib/api';
import { developerService } from '@/services/developer.service';

vi.mock('@/config/runtime', () => ({ runtime: { USE_REST_API: true, API_URL: 'https://api.example.com' } }));
vi.mock('@/lib/api', () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

describe('developer service API event dispatcher', () => {
  beforeEach(() => {
    vi.mocked(api.post).mockReset();
    vi.mocked(api.get).mockReset();
    vi.mocked(api.delete).mockReset();
    vi.unstubAllGlobals();
  });

  it('dispatches through the scoped backend contract and returns persisted deliveries', async () => {
    const delivery = { id: 'delivery-1', webhookId: 'webhook-1', event: 'contact.created' as const, status: 202, ok: true, durationMs: 12, attempts: 1, payload: {}, createdAt: '2026-07-26T12:00:00.000Z' };
    vi.mocked(api.post).mockResolvedValueOnce({ data: { eventId: 'event-1', matched: 1, deliveries: [delivery] } });

    await expect(developerService.dispatchEvent('contact.created', 'sandbox')).resolves.toEqual([delivery]);
    expect(api.post).toHaveBeenCalledWith('/api/developer/events/dispatch', { event: 'contact.created', environment: 'sandbox' }, { retry: false });
  });

  it('propagates backend failure instead of recording a local event', async () => {
    vi.mocked(api.post).mockRejectedValueOnce(new Error('DISPATCH_UNAVAILABLE'));
    await expect(developerService.dispatchEvent('contact.created', 'production')).rejects.toThrow('DISPATCH_UNAVAILABLE');
  });

  it('reads delivery logs only from the backend in API mode', async () => {
    const logs = [{ id: 'log-1', type: 'webhook' as const, endpoint: '/api/developer/webhooks/webhook-1', status: 202, latencyMs: 12, environment: 'sandbox' as const, createdAt: '2026-07-26T12:00:00.000Z' }];
    vi.mocked(api.get).mockResolvedValueOnce({ data: logs });
    await expect(developerService.listApiLogs()).resolves.toEqual(logs);
    expect(api.get).toHaveBeenCalledWith('/api/developer/logs', { retry: false });
  });

  it('mudar permissões e gerar segredo: a janela mostra o motivo da recusa, sem o aviso geral repetido', async () => {
    vi.mocked(api.patch).mockResolvedValueOnce({ data: { id: 'key-1' } });
    vi.mocked(api.post).mockResolvedValueOnce({ data: { oneTimeToken: 'SINTETICO' } });
    await developerService.updateApiKey('key-1', { permissions: ['contacts:read'] });
    await developerService.rotateApiKey('key-1');
    expect(api.patch).toHaveBeenCalledWith('/api/developer/api-keys/key-1', { permissions: ['contacts:read'] }, { retry: false, skipGlobalErrorHandler: true });
    expect(api.post).toHaveBeenCalledWith('/api/developer/api-keys/key-1/rotate', undefined, { retry: false, skipGlobalErrorHandler: true });
  });

  it('clears delivery logs through the audited backend contract', async () => {
    vi.mocked(api.delete).mockResolvedValueOnce({ data: { deleted: 3 } });
    await expect(developerService.clearApiLogs()).resolves.toBe(3);
    expect(api.delete).toHaveBeenCalledWith('/api/developer/logs', { retry: false });
  });

  it('executes only the published Sofia endpoint and redacts the API key from generated curl', async () => {
    const apiKey = `dz23_test_${'a'.repeat(32)}`;
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetcher);

    const result = await developerService.testEndpoint({
      method: 'POST',
      endpoint: '/api/sofia/message',
      environment: 'sandbox',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ channelKey: 'public-channel', contactId: 'contact-1', type: 'text', text: 'Olá' }),
    });

    expect(result.status).toBe(200);
    expect(result.curl).toContain('Bearer $DZ23_API_KEY');
    expect(result.curl).not.toContain(apiKey);
    expect(fetcher).toHaveBeenCalledWith('https://api.example.com/api/sofia/message', expect.objectContaining({
      method: 'POST', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    }));
  });

  it('fails closed for unpublished endpoints and unsafe headers without issuing a request', async () => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    const base = {
      environment: 'sandbox' as const,
      headers: { Authorization: `Bearer dz23_test_${'a'.repeat(32)}` },
    };

    await expect(developerService.testEndpoint({ ...base, method: 'GET', endpoint: '/api/contacts' }))
      .rejects.toThrow('DEVELOPER_TESTER_ENDPOINT_NOT_ALLOWED');
    await expect(developerService.testEndpoint({ ...base, method: 'POST', endpoint: '/api/sofia/message', headers: { ...base.headers, Cookie: 'secret' }, body: '{}' }))
      .rejects.toThrow('DEVELOPER_TESTER_HEADER_NOT_ALLOWED');
    expect(fetcher).not.toHaveBeenCalled();
  });
});
