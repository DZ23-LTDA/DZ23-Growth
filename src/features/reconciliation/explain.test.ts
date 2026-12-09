import { describe, expect, it } from "vitest";

import { describeSuggestion, whoLabel } from "./explain";
import { existingSuggestion } from "./reconciliation.fixtures";

const UUID = "1a2b3c4d-aaaa-4bbb-8ccc-000000000001";

describe("FIX-TELAS2 item 3: quem fez, na trilha da conciliação", () => {
  it("mostra o nome de quem conciliou quando o servidor manda `byName`", () => {
    expect(whoLabel(UUID, "Maria Souza")).toBe("Maria Souza");
  });

  it("automática sem nome: 'o DZ23, sozinho'", () => {
    expect(whoLabel(UUID, null, true)).toBe("o DZ23, sozinho");
    expect(whoLabel("sistema:conciliacao-automatica", null)).toBe("o DZ23, sozinho");
  });

  it("manual sem nome (pessoa sem nome cadastrado) cai no código curto, como antes", () => {
    expect(whoLabel(UUID, null)).toBe("usuário 1a2b3c4d");
    expect(whoLabel(UUID)).toBe("usuário 1a2b3c4d");
    expect(whoLabel("alguem")).toBe("alguem");
  });

  it("`byName` em branco não vira nome vazio", () => {
    expect(whoLabel(UUID, "   ")).toBe("usuário 1a2b3c4d");
  });
});

describe("FIX-TELAS2 item 3: explicação da baixa que já existe usa o `origin`", () => {
  const lookups = { installments: new Map(), rules: new Map(), categories: new Map() };

  it("tarifa do provedor vem do `origin.providerFee`, sem ler o texto", () => {
    const suggestion = existingSuggestion({
      reasons: ["texto novo do servidor"],
      origin: { source: "cobranca", documentOrigin: "cobranca", providerFee: true, paidOn: "2026-12-05", documentId: "d1" },
    });
    const description = describeSuggestion(suggestion, lookups);
    expect(description.providerFee).toBe(true);
    expect(description.title).toBe("Tarifa do provedor (registrada automaticamente)");
  });
});
