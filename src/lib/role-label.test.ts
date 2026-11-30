import { describe, expect, it } from "vitest";

import { roleLabel } from "./role-label";

describe("roleLabel", () => {
  it("writes the job title in the language the product is written in", () => {
    expect(roleLabel("operator")).toBe("Operador");
    expect(roleLabel("tenant_owner")).toBe("Proprietário");
    expect(roleLabel("viewer")).toBe("Somente leitura");
  });

  it("never leaves the field blank when a role is missing or unknown", () => {
    expect(roleLabel(undefined)).toBe("—");
    expect(roleLabel("papel_novo")).toBe("papel_novo");
  });

  it("covers every role the authorisation model can assign", () => {
    // Kept in step with MembershipRole and ActorRole in the backend: a role that
    // reaches the screen untranslated is exactly the defect this file exists for.
    const roles = [
      "platform_owner", "tenant_owner", "tenant_admin", "company_owner", "company_admin",
      "manager", "operator", "viewer", "lawyer", "accountant", "system",
    ];
    for (const role of roles) expect(roleLabel(role)).not.toBe(role);
  });
});
