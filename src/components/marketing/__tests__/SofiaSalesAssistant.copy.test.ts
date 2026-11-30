import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { PERGUNTAS_FREQUENTES } from "@/config/faq";

// DEC-47 (F0-B6): os textos comerciais da Sofia seguem a v1 — 14 dias grátis sem cartão (D19),
// sem Equipe em Campo e sem módulos por segmento.
const fonte = readFileSync(path.resolve(__dirname, "../SofiaSalesAssistant.tsx"), "utf8");

describe("textos comerciais da Sofia", () => {
  it("o assistente oferece 14 dias grátis sem cartão", () => {
    expect(fonte).toMatch(/14 dias grátis/);
    expect(fonte).toMatch(/sem cartão/);
    expect(fonte).not.toMatch(/30 dias/);
  });

  it("o assistente não fala de segmento nem de Equipe em Campo", () => {
    expect(fonte).not.toMatch(/segmento/i);
    expect(fonte).not.toMatch(/Equipe em Campo/i);
  });

  it("o FAQ de teste grátis fala em 14 dias sem cartão", () => {
    const texto = JSON.stringify(PERGUNTAS_FREQUENTES);
    expect(texto).toMatch(/14 dias grátis/);
    expect(texto).not.toMatch(/30 dias/);
  });
});
