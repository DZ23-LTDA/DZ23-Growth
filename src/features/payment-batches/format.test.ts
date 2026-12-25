import { describe, expect, it } from "vitest";

import { BATCH_STATUS_LABEL, ITEM_STATUS_LABEL, approvalsText, maskDocument, requiredApprovalsFor } from "./format";
import { hojeNoFuso } from "@/lib/date-br";

describe("format — pagamento em lote (F3-I6)", () => {
  it("toda situação do servidor tem texto em português", () => {
    for (const status of ["rascunho", "aguardando_aprovacao", "aprovado", "enviado", "concluido", "parcial", "recusado", "cancelado", "interrompido"] as const) {
      expect(BATCH_STATUS_LABEL[status]).toBeTruthy();
    }
    for (const status of ["pendente", "enviando", "agendado", "pago", "falhou", "cancelado", "verificar"] as const) {
      expect(ITEM_STATUS_LABEL[status]).toBeTruthy();
    }
  });

  it("singular e plural das aprovações", () => {
    expect(approvalsText(1)).toBe("Precisa de 1 aprovação");
    expect(approvalsText(2)).toBe("Precisa de 2 aprovações");
  });

  it("alçada: acha a faixa pelo total (centavos), sem buraco", () => {
    const policies = [{ minCents: 0, maxCents: 500_000, requiredApprovals: 1 }, { minCents: 500_001, maxCents: null, requiredApprovals: 2 }];
    expect(requiredApprovalsFor(500_000, policies)).toBe(1);
    expect(requiredApprovalsFor(500_001, policies)).toBe(2);
    expect(requiredApprovalsFor(0, policies)).toBe(1);
    expect(requiredApprovalsFor(10, [])).toBeNull();
  });

  it("documento: CNPJ mostra só o final; CPF só os últimos dígitos", () => {
    expect(maskDocument("12345678000195")).toBe("••.•••.•••/0001-95");
    expect(maskDocument("52998224725")).toBe("•••.•••.•••-25");
    expect(maskDocument("")).toBe("—");
  });

  it("'hoje' é a data de Brasília", () => {
    expect(hojeNoFuso("America/Sao_Paulo", new Date("2026-12-10T02:30:00.000Z"))).toBe("2026-12-09");
    expect(hojeNoFuso("America/Sao_Paulo", new Date("2026-12-10T12:00:00.000Z"))).toBe("2026-12-10");
  });
});
