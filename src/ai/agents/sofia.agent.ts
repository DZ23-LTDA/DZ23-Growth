export interface SofiaTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface SofiaAgent {
  id: string;
  name: string;
  systemPromptRef: string;
  tools: string[];
}

export const sofiaAgent: SofiaAgent = {
  id: "sofia.core",
  name: "Sofia",
  systemPromptRef: "system",
  tools: ["crm.create_deal", "whatsapp.send_message"],
};
