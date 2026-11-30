import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '@/lib/api';
import { ProfileApiClient } from './profile.service';

vi.mock('@/lib/api', () => ({ api: { get: vi.fn(), patch: vi.fn() } }));

describe('ProfileApiClient', () => {
  beforeEach(() => vi.clearAllMocks());
  it('uses the authenticated profile contract', async () => {
    const profile = { name: 'Maria', email: 'maria@example.com', phone: '', role: null, avatarDataUrl: null, language: 'pt-BR' as const, timezone: 'America/Sao_Paulo', updatedAt: '2026-07-28T00:00:00.000Z' };
    vi.mocked(api.get).mockResolvedValue({ data: profile });
    vi.mocked(api.patch).mockResolvedValue({ data: profile });
    await expect(ProfileApiClient.get()).resolves.toEqual(profile);
    await expect(ProfileApiClient.update({ displayName: 'Maria', locale: 'pt-BR', timezone: 'America/Sao_Paulo' })).resolves.toEqual(profile);
    expect(api.patch).toHaveBeenCalledWith('/api/profile', expect.objectContaining({ displayName: 'Maria' }), expect.any(Object));
  });
});
