// ============================================================================
// Adapter Meta Cloud API (conceitual, sem chamadas reais no frontend).
// Credenciais reais (access token, phone_number_id, waba_id) devem ser
// armazenadas apenas no backend/vault; o frontend só envia comandos.
// ============================================================================
import type { WhatsAppAdapter, WhatsAppTemplate } from "@/types/whatsapp-provider";

export const metaCloudAdapter: WhatsAppAdapter = {
  provider: "meta_cloud",
  async sendText() {
    throw new Error("[metaCloudAdapter.sendText] só pode ser executado no backend.");
  },
  async sendTemplate() {
    throw new Error("[metaCloudAdapter.sendTemplate] só pode ser executado no backend.");
  },
  async listTemplates(): Promise<WhatsAppTemplate[]> {
    return [];
  },
};
