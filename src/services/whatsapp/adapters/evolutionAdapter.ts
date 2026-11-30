// ============================================================================
// Adapter Evolution API (conceitual, sem chamadas reais no frontend).
// Toda comunicação real com Evolution acontece no backend.
// ============================================================================
import type { WhatsAppAdapter, WhatsAppTemplate } from "@/types/whatsapp-provider";

export const evolutionAdapter: WhatsAppAdapter = {
  provider: "evolution",
  async sendText() {
    throw new Error("[evolutionAdapter.sendText] chamada real só é permitida no backend.");
  },
  async sendTemplate() {
    // Evolution não trabalha com templates aprovados pela Meta; apenas mensagens livres.
    throw new Error("[evolutionAdapter.sendTemplate] Evolution não usa templates da Meta.");
  },
  async listTemplates(): Promise<WhatsAppTemplate[]> {
    return [];
  },
};
