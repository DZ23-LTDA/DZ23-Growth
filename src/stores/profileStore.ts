import { create } from "zustand";
import { persist } from "zustand/middleware";

export interface UserProfile {
  name: string;
  email: string;
  phone: string;
  role: string;
  avatarDataUrl?: string;
  language: "pt-BR" | "en-US" | "es-ES";
  timezone: string;
}

const defaults: UserProfile = {
  name: "Ana Souza",
  email: "ana.souza@sofia.os",
  phone: "+55 11 99999-0000",
  role: "Head of Growth",
  language: "pt-BR",
  timezone: "America/Sao_Paulo",
};

interface State extends UserProfile {
  update: (patch: Partial<UserProfile>) => void;
  reset: () => void;
}

export const useProfileStore = create<State>()(
  persist(
    (set) => ({
      ...defaults,
      update: (patch) => set(patch),
      reset: () => set({ ...defaults }),
    }),
    { name: "sofia_os_profile" },
  ),
);
