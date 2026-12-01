import { create } from "zustand";
import { persist } from "zustand/middleware";

export type Density = "compact" | "normal" | "comfortable";

export interface Preferences {
  dateFormat: "dd/MM/yyyy" | "MM/dd/yyyy" | "yyyy-MM-dd";
  currency: "BRL" | "USD" | "EUR";
  homePage: "/dashboard" | "/crm" | "/whatsapp" | "/finance";
  /**
   * Atalhos de uma tecla: a sequência N + letra do "Novo registro" (F1-G3). Ligado por padrão;
   * desligar atende a WCAG 2.1.4 (quem usa leitor de tela ou comando de voz). Ctrl+K continua.
   */
  singleKeyShortcuts: boolean;
  density: Density;
}

const defaults: Preferences = {
  dateFormat: "dd/MM/yyyy",
  currency: "BRL",
  homePage: "/dashboard",
  singleKeyShortcuts: true,
  density: "normal",
};

interface State extends Preferences {
  update: (patch: Partial<Preferences>) => void;
  reset: () => void;
}

export const usePreferencesStore = create<State>()(
  persist(
    (set) => ({
      ...defaults,
      update: (patch) => set(patch),
      reset: () => set({ ...defaults }),
    }),
    {
      name: "sofia_os_preferences",
      // F1-FIX7 item 8: v1 troca `showShortcuts` (antigo) por `singleKeyShortcuts` sem perder a
      // escolha de quem tinha desligado os atalhos.
      version: 1,
      migrate: (persisted) => migratePreferences(persisted),
    },
  ),
);

export function migratePreferences(persisted: unknown): Partial<Preferences> {
  if (!persisted || typeof persisted !== "object") return {};
  const { showShortcuts, ...rest } = persisted as Record<string, unknown>;
  const migrated = rest as Partial<Preferences>;
  if (typeof migrated.singleKeyShortcuts !== "boolean" && typeof showShortcuts === "boolean") {
    migrated.singleKeyShortcuts = showShortcuts;
  }
  return migrated;
}
