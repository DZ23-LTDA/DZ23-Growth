import type { AccessGrant, AccessScopes, PresetProfileKey } from "../../backend/shared/src/access-control";
import { api } from "@/lib/api";

/**
 * F1-C5 — cliente dos perfis de acesso da empresa da sessão (rotas da F1-C4, todas exigem
 * `users.edit` no servidor). O servidor decide e valida tudo; aqui só ida e volta.
 */
export interface AccessProfileDto {
  id: string;
  name: string;
  presetKey: PresetProfileKey | null;
  isSystem: boolean;
  grants: AccessGrant[];
  scopes: AccessScopes;
  memberCount?: number;
}

export interface AccessProfileInput {
  name: string;
  grants: AccessGrant[];
  scopes: AccessScopes;
}

export interface MemberProfileAssignment {
  userId: string;
  profileId: string;
  profileName: string;
}

interface Envelope<T> {
  data?: T;
}

function unwrap<T>(value: Envelope<T> | T): T {
  if (value && typeof value === "object" && "data" in value) return (value as Envelope<T>).data as T;
  return value as T;
}

const options = { retry: false, skipGlobalErrorHandler: true } as const;

export const AccessProfilesApiClient = {
  async list(): Promise<AccessProfileDto[]> {
    return unwrap(await api.get<Envelope<{ items: AccessProfileDto[] }>>("/api/access/profiles", options)).items;
  },

  async create(input: AccessProfileInput): Promise<AccessProfileDto> {
    return unwrap(await api.post<Envelope<AccessProfileDto>>("/api/access/profiles", input, options));
  },

  async update(id: string, input: AccessProfileInput): Promise<AccessProfileDto> {
    return unwrap(await api.put<Envelope<AccessProfileDto>>(`/api/access/profiles/${encodeURIComponent(id)}`, input, options));
  },

  async remove(id: string): Promise<void> {
    await api.delete(`/api/access/profiles/${encodeURIComponent(id)}`, options);
  },

  async assignMember(userId: string, profileId: string): Promise<MemberProfileAssignment> {
    return unwrap(await api.put<Envelope<MemberProfileAssignment>>(
      `/api/access/members/${encodeURIComponent(userId)}`,
      { profileId },
      options,
    ));
  },
};
