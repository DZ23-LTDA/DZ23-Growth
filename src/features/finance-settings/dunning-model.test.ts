import { describe, expect, it } from "vitest";

import type { DunningPolicy } from "./api";
import { checkDunning, draftFromPolicy, offsetPhrase, previewMessage, removedOffsets, stripDocuments } from "./dunning-model";

const POLICY: DunningPolicy = {
  active: true, quietStart: "08:00", quietEnd: "20:00", allowSunday: false, whatsappTemplateName: null, whatsappTemplateLanguage: "pt_BR",
  steps: [
    { offsetDays: -3, channels: ["email"], templateKey: "lembrete_antes", attachCharge: true },
    { offsetDays: 5, channels: ["email", "sms"], templateKey: "atraso_leve", attachCharge: false },
  ],
};

describe("régua: palavras e conferência", () => {
  it("dia relativo ao vencimento em palavras", () => {
    expect(offsetPhrase(-3)).toBe("3 dias antes do vencimento");
    expect(offsetPhrase(-1)).toBe("1 dia antes do vencimento");
    expect(offsetPhrase(0)).toBe("No dia do vencimento");
    expect(offsetPhrase(5)).toBe("5 dias depois do vencimento");
  });

  it("política válida volta igual, em ordem; dia repetido, janela e canal vazio são recusados", () => {
    expect(checkDunning(draftFromPolicy(POLICY)).policy).toEqual(POLICY);
    const dup = draftFromPolicy(POLICY);
    dup.steps[1]!.offsetText = "-3";
    const check = checkDunning(dup);
    expect(check.policy).toBeNull();
    expect(check.steps.get(dup.steps[1]!.key)!.join(" ")).toMatch(/Já existe um passo/u);
    const early = { ...draftFromPolicy(POLICY), quietStart: "06:00" };
    expect(checkDunning(early).general.join(" ")).toMatch(/08:00 às 20:00/u);
    const reversed = { ...draftFromPolicy(POLICY), quietStart: "18:00", quietEnd: "10:00" };
    expect(checkDunning(reversed).policy).toBeNull();
    const noChannel = draftFromPolicy(POLICY);
    noChannel.steps[0]!.channels = [];
    expect(checkDunning(noChannel).policy).toBeNull();
  });

  it("WhatsApp sem modelo é só aviso; modelo mal escrito bloqueia", () => {
    const draft = draftFromPolicy({ ...POLICY, steps: [{ offsetDays: 0, channels: ["whatsapp"], templateKey: "vence_hoje", attachCharge: true }] });
    const check = checkDunning(draft);
    expect(check.policy).not.toBeNull();
    expect(check.warnings.join(" ")).toMatch(/modelo aprovado/u);
    expect(checkDunning({ ...draft, whatsappTemplateName: "Cobranca Padrão" }).policy).toBeNull();
  });

  it("passos que saíram da régua", () => {
    expect(removedOffsets(POLICY.steps, [POLICY.steps[0]!])).toEqual([5]);
  });
});

describe("prévia da régua (dados de exemplo, nunca CPF)", () => {
  it("e-mail usa o primeiro nome, o valor e o vencimento de exemplo", () => {
    const p = previewMessage({ offsetDays: -3, templateKey: "lembrete_antes", attachCharge: true }, "email", "Padaria Sol");
    expect(p.subject).toBe("Lembrete de pagamento — Padaria Sol");
    expect(p.body).toContain("Olá, Maria!");
    expect(p.body).toContain("R$ 350,00");
    expect(p.body).toContain("10/12/2026");
    expect(p.body).toContain("Se já pagou, desconsidere");
  });

  it("SMS sem acento e com a saída; WhatsApp mostra os 5 campos do modelo", () => {
    const sms = previewMessage({ offsetDays: 5, templateKey: "atraso_leve", attachCharge: false }, "sms", "Padaria São João");
    expect([...sms.body].every((ch) => ch.charCodeAt(0) < 128)).toBe(true);
    expect(sms.body).toContain("Sair:");
    const wa = previewMessage({ offsetDays: 0, templateKey: "vence_hoje", attachCharge: true }, "whatsapp", "Padaria Sol");
    expect(wa.params!.map((x) => x.slot)).toEqual(["{{1}}", "{{2}}", "{{3}}", "{{4}}", "{{5}}"]);
  });

  it("CPF e CNPJ no nome da empresa são cortados em todos os canais", () => {
    const dirty = "Padaria 12.345.678/0001-95 e 529.982.247-25 e 52998224725";
    for (const channel of ["email", "sms", "whatsapp"] as const) {
      const p = previewMessage({ offsetDays: 0, templateKey: "vence_hoje", attachCharge: true }, channel, dirty);
      const text = JSON.stringify(p);
      expect(text).not.toMatch(/\d{3}\.\d{3}\.\d{3}-\d{2}/u);
      expect(text).not.toMatch(/\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}/u);
      expect(text).not.toMatch(/\d{9,}/u);
    }
    expect(stripDocuments("vence em 10/12/2026 R$ 1.234,56")).toBe("vence em 10/12/2026 R$ 1.234,56");
  });
});
