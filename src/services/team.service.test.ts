import { describe, expect, it } from "vitest";

import { INVITABLE_TEAM_ROLES, toBackendMembershipRole, toTeamMember } from "./team.service";

describe("team specialist membership roles", () => {
  it("maps specialist roles to the canonical backend contract", () => {
    expect(toBackendMembershipRole("Advogado")).toBe("lawyer");
    expect(toBackendMembershipRole("Contador")).toBe("accountant");
  });

  it("preserves specialist roles returned by the backend", () => {
    expect(toTeamMember({ id: "lawyer", name: "Ana", email: "ana@example.com", role: "employee", membershipRole: "lawyer" }).role).toBe("Advogado");
    expect(toTeamMember({ id: "accountant", name: "Bia", email: "bia@example.com", role: "employee", membershipRole: "accountant" }).role).toBe("Contador");
  });
});

// F1-FIX4 item 5: Vendedor e Financeiro viram papéis próprios do convite (antes Financeiro caía em
// "viewer" e Vendedor não existia). O backend aplica o perfil pronto do papel ao convidado.
describe("F1-FIX4 item 5: convite com Vendedor e Financeiro", () => {
  it("Vendedor → sales e Financeiro → financial, nos dois sentidos", () => {
    expect(toBackendMembershipRole("Vendedor")).toBe("sales");
    expect(toBackendMembershipRole("Financeiro")).toBe("financial");
    expect(toTeamMember({ id: "s", name: "Sol", email: "s@example.com", role: "sales", membershipRole: "sales" }).role).toBe("Vendedor");
    expect(toTeamMember({ id: "f", name: "Fê", email: "f@example.com", role: "financial", membershipRole: "financial" }).role).toBe("Financeiro");
  });

  it("a lista de papéis do convite (modo API) traz Vendedor e Financeiro, todos com papel no servidor", () => {
    expect(INVITABLE_TEAM_ROLES).toEqual(expect.arrayContaining(["Vendedor", "Financeiro"]));
    expect(INVITABLE_TEAM_ROLES).not.toContain("Dono");
    for (const role of INVITABLE_TEAM_ROLES) expect(toBackendMembershipRole(role), role).toBeDefined();
  });
});
