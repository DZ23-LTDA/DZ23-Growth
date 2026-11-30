import { describe, expect, it } from "vitest";

import { toBackendMembershipRole, toTeamMember } from "./team.service";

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
