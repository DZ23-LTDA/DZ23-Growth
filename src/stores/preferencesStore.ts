import { create } from "zustand";
import { persist } from "zustand/middleware";

export type Density = "compact" | "normal" | "comfortable";

export interface Preferences {
  dateFormat: "dd/MM/yyyy" | "MM/dd/yyyy" | "yyyy-MM-dd";
  currency: "BRL" | "USD" | "EUR";
  homePage: "/dashboard" | "/crm" | "/whatsapp" | "/finance";
  showShortcuts: boolean;
  density: Density;
}

const defaults: Preferences = {
  dateFormat: "dd/MM/yyyy",
  currency: "BRL",
  homePage: "/dashboard",
  showShortcuts: true,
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
    { name: "sofia_os_preferences" },
  ),
);
