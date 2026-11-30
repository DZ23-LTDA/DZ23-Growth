import { api } from '@/lib/api';

type Envelope<T> = { data: T };
export type ProfileDto = { name: string; email: string; phone: string; role: string | null; avatarDataUrl: string | null; language: 'pt-BR' | 'en-US' | 'es-ES'; timezone: string; updatedAt: string };

export const ProfileApiClient = {
  async get(): Promise<ProfileDto> { return (await api.get<Envelope<ProfileDto>>('/api/profile', { retry: false, skipGlobalErrorHandler: true })).data; },
  async update(input: { displayName: string; phone?: string; avatarDataUrl?: string | null; locale: ProfileDto['language']; timezone: string }): Promise<ProfileDto> {
    return (await api.patch<Envelope<ProfileDto>>('/api/profile', input, { retry: false, skipGlobalErrorHandler: true })).data;
  },
};
