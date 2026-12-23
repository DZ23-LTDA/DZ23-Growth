import { describe, expect, it } from "vitest";

import { AGENT_ERROR_FALLBACK, agentErrorLabel, automationStatusLabel, operationRiskLabel, operationStatusLabel, providerLabel, toolLabel } from "@/components/agents/agent-labels";

import { auditActionLabel, availabilityLabel, intentLabel, personLabel, sentimentLabel, tagLabel, urgencyLabel } from "./inbox-labels";

/** PONTOS-W2 (item 6): o código do servidor vira palavra simples; código novo ganha um texto neutro, nunca aparece cru. */
describe("palavras das conversas e da Sofia", () => {
  it.each([
    [intentLabel, ["support", "sales", "finance", "fiscal", "operations", "human_handoff", "unknown"]],
    [urgencyLabel, ["low", "normal", "high", "critical"]],
    [sentimentLabel, ["negative", "neutral", "positive"]],
    [availabilityLabel, ["online", "busy", "offline"]],
    [operationStatusLabel, ["pending_approval", "approved", "running", "completed", "failed", "denied", "expired", "cancelled"]],
    [operationRiskLabel, ["low", "medium", "high", "critical"]],
    [automationStatusLabel, ["draft", "active", "paused"]],
    [toolLabel, ["automations.set_enabled", "contracts.create_draft", "deals.apply_discount", "documents.create_draft", "finance.create_receivable", "tasks.create", "whatsapp.send_text"]],
    [auditActionLabel, ["queue.created", "team.deactivated", "label.deleted", "macro.updated", "member.saved", "holiday.created", "business_hours.replaced", "conversation.link_created", "contact.party_confirmed", "message.resent", "note.created", "sofia.intelligence_decision"]],
  ] as Array<[(code: string) => string, string[]]>)("%# cada código conhecido tem o seu texto, diferente do código e dos outros", (label, codes) => {
    const texts = codes.map(label);
    expect(new Set(texts).size).toBe(codes.length);
    for (const [index, code] of codes.entries()) expect(texts[index]).not.toBe(code);
    const fallback = label("codigo_novo.do_servidor");
    expect(fallback).not.toMatch(/codigo_novo|do_servidor|undefined/u);
    if (!codes.includes("unknown")) expect(texts).not.toContain(fallback);
    // `toString` existe em todo objeto: não pode virar texto da tela.
    expect(label("toString")).toBe(fallback);
  });

  it("os três valores vistos na tela", () => {
    expect([intentLabel("operations"), urgencyLabel("normal"), sentimentLabel("neutral")]).toEqual(["Pedido ou entrega", "Urgência normal", "Tom neutro"]);
  });

  it("etiqueta criada pelo sistema vira texto; a da equipe aparece como foi escrita", () => {
    expect(tagLabel("provider:meta_whatsapp")).toBe("WhatsApp oficial");
    expect(tagLabel("provider:evolution")).toBe("WhatsApp por QR Code");
    expect(tagLabel("provider:canal_novo")).toBe("Outro canal");
    expect(tagLabel("wa:5511999990000")).toBe("Telefone +5511999990000");
    expect(tagLabel("cliente antigo")).toBe("#cliente antigo");
  });

  it("pessoa aparece pelo nome; o identificador nunca aparece", () => {
    const people = [{ id: "8a1f0000-0000-4000-8000-000000000001", name: "Ana SINTETICO" }];
    expect(personLabel(null)).toBe("Não atribuído");
    expect(personLabel(people[0]!.id, { people })).toBe("Ana SINTETICO");
    expect(personLabel(people[0]!.id, { currentUserId: people[0]!.id })).toBe("Você");
    expect(personLabel("8a1f0000-0000-4000-8000-000000000002", { people })).toBe("Pessoa da equipe");
    expect(personLabel("user_abc")).toBe("Pessoa da equipe");
    // FIX-F7-W2B: versão antiga gravava a palavra "Você"; para quem lê, seria outra pessoa.
    expect(personLabel("Você", { currentUserId: people[0]!.id })).toBe("Pessoa da equipe");
    expect(personLabel("Bruno Lima")).toBe("Bruno Lima");
    expect(personLabel("system")).toBe("Sistema");
  });

  it("motivo de falha e inteligência usada não mostram o código", () => {
    expect(agentErrorLabel("AGENT_TOOL_LIMIT_EXCEEDED")).toMatch(/limite/u);
    expect(agentErrorLabel("CODIGO_NOVO")).toBe(AGENT_ERROR_FALLBACK);
    expect(providerLabel("ollama")).toBe("Ollama");
    expect(providerLabel("motor_novo")).toBe("Inteligência configurada pela empresa");
  });
});
