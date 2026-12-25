import { describe, expect, it } from "vitest";

import type { AccessResource } from "@/features/access/useAccess";

import { homeAreasNotSeen } from "./homeAccess";

const seeing = (...resources: AccessResource[]) => (resource: AccessResource) => resources.includes(resource);
const without = (...resources: AccessResource[]) => (resource: AccessResource) => !resources.includes(resource);

describe("áreas do Início que o perfil não vê (J2-D13)", () => {
  it("quem vê tudo não recebe nenhuma", () => {
    for (const branch of ["comercio", "servicos", "industria", "misto", "nao_definido"] as const) expect(homeAreasNotSeen(branch, () => true), branch).toEqual([]);
  });

  it("só fala das telas que o ramo usa", () => {
    expect(homeAreasNotSeen("servicos", seeing())).toEqual(["Agenda", "Notas fiscais", "Ordens de serviço", "Sofia"]);
    expect(homeAreasNotSeen("comercio", seeing("inventory"))).toEqual(["Agenda", "Notas fiscais", "Caixa", "Compras", "Sofia"]);
  });

  it("financeiro pela metade diz qual metade falta; sem nenhuma, quem fala é o resumo", () => {
    expect(homeAreasNotSeen("comercio", without("finance_receivables"))).toEqual(["Contas a receber"]);
    expect(homeAreasNotSeen("comercio", without("finance_payables", "bank_accounts"))).toEqual(["Contas a pagar", "Contas bancárias"]);
    expect(homeAreasNotSeen("comercio", without("finance_payables", "finance_receivables", "bank_accounts"))).toEqual([]);
  });
});
