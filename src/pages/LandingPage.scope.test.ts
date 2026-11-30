import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

// F0-B6 (DEC-47): a página de vendas só mostra o que a v1 tem. Módulos removidos (D12) não aparecem
// no menu de produtos nem na faixa de recursos, e os ícones vêm do lucide-react (react-icons saiu).
const fonte = readFileSync(path.resolve(__dirname, "LandingPage.tsx"), "utf8");

describe("página de vendas na v1", () => {
  it.each([
    "Equipe em Campo",
    "Rastreamento",
    "Device Hub",
    "Ordens de Serviço",
    "Crédito / Empréstimos",
    "Recuperação de Leads",
    "Campanhas",
    "Assinaturas",
  ])("não anuncia %s", (modulo) => {
    expect(fonte).not.toContain(`"${modulo}"`);
  });

  it("não usa react-icons", () => {
    expect(fonte).not.toMatch(/from "react-icons/);
  });
});
