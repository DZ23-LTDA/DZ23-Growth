import { create } from "zustand";
import { persist } from "zustand/middleware";

import { registerTenantStore, tenantStorage } from "@/lib/tenantStorage";
import type { SendWhatsAppProvider } from "@/services/whatsapp";

interface WhatsAppChannelPreferenceState {
  provider: SendWhatsAppProvider | null;
  connectionId: string | null;
  setPreferredChannel: (input: { provider: SendWhatsAppProvider; connectionId?: string | null }) => void;
  clearPreferredChannel: () => void;
}

export const useWhatsAppChannelPreferenceStore = create<WhatsAppChannelPreferenceState>()(
  persist(
    (set) => ({
      provider: null,
      connectionId: null,
      setPreferredChannel: ({ provider, connectionId = null }) => set({ provider, connectionId }),
      clearPreferredChannel: () => set({ provider: null, connectionId: null }),
    }),
    {
      name: "dz23.whatsapp.channel-preference",
      storage: tenantStorage,
      version: 1,
    },
  ),
);

registerTenantStore(useWhatsAppChannelPreferenceStore);
