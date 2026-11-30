import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { AppSettings } from "@/types/sofia";
import { registerTenantStore, tenantStorage } from "@/lib/tenantStorage";

interface State extends AppSettings {
  set: (patch: Partial<AppSettings>) => void;
  reset: () => void;
}

const defaults: AppSettings = {
  brandName: "DZ23",
  primaryColor: "#0f766e",
  logoDataUrl: undefined,
};

export const useSettingsStore = create<State>()(
  persist(
    (set) => ({
      ...defaults,
      set: (patch) => set(patch),
      reset: () => set({ ...defaults }),
    }),
    {
      name: "dz23.settings",
      storage: tenantStorage,
      version: 2,
      migrate: (state) => {
        const s = (state ?? {}) as Partial<AppSettings>;
        if (!s.brandName || /sofia/i.test(s.brandName)) s.brandName = "DZ23";
        return s as State;
      },
    },
  ),
);


registerTenantStore(useSettingsStore);
