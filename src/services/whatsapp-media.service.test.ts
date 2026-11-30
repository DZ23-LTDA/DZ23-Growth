import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '@/lib/api';
import { WhatsAppMediaApiClient } from './whatsapp-media.service';

vi.mock('@/lib/api', () => ({ api: { post: vi.fn() } }));

describe('WhatsAppMediaApiClient', () => {
  beforeEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); });

  it('uploads bytes to the signed company asset and completes it before returning', async () => {
    vi.mocked(api.post)
      .mockResolvedValueOnce({ data: { asset: { id: 'asset-1' }, uploadUrl: 'https://storage.test/upload' } })
      .mockResolvedValueOnce({ data: { id: 'asset-1', status: 'ready' } });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const file = new File(['image-bytes'], 'foto.png', { type: 'image/png' });

    await expect(WhatsAppMediaApiClient.upload('company-a', file)).resolves.toEqual({ assetId: 'asset-1' });
    expect(api.post).toHaveBeenNthCalledWith(1, '/api/assets/upload-requests?companyId=company-a', expect.objectContaining({ purpose: 'attachment', filename: 'foto.png', mimeType: 'image/png' }), expect.any(Object));
    expect(fetchMock).toHaveBeenCalledWith('https://storage.test/upload', expect.objectContaining({ method: 'PUT', body: expect.any(ArrayBuffer) }));
    expect(api.post).toHaveBeenNthCalledWith(2, '/api/assets/asset-1/complete?companyId=company-a', {}, expect.any(Object));
  });
});
