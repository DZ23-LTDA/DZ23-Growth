import type { SofiaTool } from "@/ai/agents/sofia.agent";

export const whatsappTools: SofiaTool[] = [
  {
    name: "whatsapp.send_message",
    description: "Envia mensagem via Evolution API.",
    parameters: { to: "string", body: "string" },
  },
];
