import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '@/lib/api';
import { BrandingApiClient } from './branding.service';
vi.mock('@/lib/api', () => ({ api: { get: vi.fn(), put: vi.fn(), post: vi.fn() } }));
describe('BrandingApiClient', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  it('uploads logo bytes through the authenticated API instead of exposing storage', async () => { vi.mocked(api.post).mockResolvedValueOnce({ data: { asset: { id: 'asset-1' } } }).mockResolvedValueOnce({ data: { id: 'asset-1', status: 'ready' } }); const file = new File(['logo-bytes'], 'logo.png', { type: 'image/png' }); await expect(BrandingApiClient.uploadLogo('company-a', file)).resolves.toEqual({ assetId: 'asset-1' }); expect(api.post).toHaveBeenNthCalledWith(1, '/api/assets/upload-requests?companyId=company-a', expect.objectContaining({ purpose: 'logo', filename: 'logo.png', mimeType: 'image/png', sizeBytes: file.size, sha256: expect.stringMatching(/^[0-9a-f]{64}$/u) }), expect.any(Object)); expect(api.post).toHaveBeenNthCalledWith(2, '/api/assets/asset-1/content?companyId=company-a', { contentBase64: expect.stringMatching(/^[A-Za-z0-9+/]+=*$/u) }, expect.any(Object)); });
  it('does not report success when the authenticated content upload fails', async () => { vi.mocked(api.post).mockResolvedValueOnce({ data: { asset: { id: 'asset-1' } } }).mockRejectedValueOnce(new Error('storage unavailable')); await expect(BrandingApiClient.uploadLogo('company-a', new File(['logo'], 'logo.png', { type: 'image/png' }))).rejects.toThrow('storage unavailable'); expect(api.post).toHaveBeenCalledTimes(2); });
});
