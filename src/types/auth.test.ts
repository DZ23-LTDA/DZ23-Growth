import { describe, expect, it } from "vitest";

import { permissionsForRole, ROLE_PERMISSIONS } from "./auth";

describe("permissões por papel", () => {
  it.each(["admin", "manager", "operator", "financial", "sales", "technician", "employee"] as const)(
    "dá a %s acesso ao início e à Sofia",
    (role) => {
      expect(permissionsForRole(role)).toContain("dashboard.view");
      expect(permissionsForRole(role)).toContain("sofia.view");
    },
  );

  it("mantém o funcionário restrito às próprias rotinas", () => {
    expect(ROLE_PERMISSIONS.employee).toEqual(["dashboard.view", "tasks.view", "calendar.view", "sofia.view"]);
  });

  it("does not grant platform administration to an employee", () => {
    expect(permissionsForRole("employee")).not.toContain("platform.admin");
    expect(permissionsForRole("employee")).not.toContain("settings.view");
  });

  it("não concede permissão de tela removida da v1 (construtor de fluxos)", () => {
    const todas = new Set(Object.values(ROLE_PERMISSIONS).flat());
    expect([...todas].filter((p) => p.startsWith("workflow_builder"))).toEqual([]);
  });
});
