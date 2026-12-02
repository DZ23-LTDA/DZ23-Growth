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

// F02-FIX4 item 3: sem pessoa fictícia. Nome e e-mail reais vêm da sessão; vazio aqui é o
// sinal para a interface mostrar algo neutro ("Sua conta").
const defaults: UserProfile = {
  name: "",
  email: "",
  phone: "",
  role: "",
  language: "pt-BR",
  timezone: "America/Sao_Paulo",
};

/** Valores do perfil de demonstração que versões antigas deixaram salvos no navegador. */
const LEGACY_DEMO_VALUES: Partial<Record<keyof UserProfile, string>> = {
  name: "Ana Souza",
  email: "ana.souza@sofia.os",
  phone: "+55 11 99999-0000",
  role: "Head of Growth",
};

function withoutLegacyDemo(persisted: unknown): Partial<UserProfile> {
  if (!persisted || typeof persisted !== "object") return {};
  const next = { ...(persisted as Partial<UserProfile>) };
  for (const [field, demo] of Object.entries(LEGACY_DEMO_VALUES) as [keyof UserProfile, string][]) {
    if (next[field] === demo) (next as Record<string, unknown>)[field] = "";
  }
  return next;
}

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
    {
      name: "sofia_os_profile",
      version: 1,
      migrate: (persisted) => withoutLegacyDemo(persisted) as State,
    },
  ),
);
