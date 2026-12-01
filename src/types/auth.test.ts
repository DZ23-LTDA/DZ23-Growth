import { describe, expect, it } from "vitest";

import { isPlatformPermission, PLATFORM_PERMISSIONS } from "./auth";

/**
 * F1-C5: o navegador não tem mais a matriz de permissões por papel (a tabela saiu). O que
 * resta em `types/auth` são só as permissões da plataforma DZ23 (Admin Master).
 */
describe("permissões da plataforma", () => {
  it("são só as do Admin Master", () => {
    expect(PLATFORM_PERMISSIONS).toEqual(["platform.admin", "platform.read"]);
  });

  it("reconhece só as da plataforma; permissões de tela antigas não passam", () => {
    expect(isPlatformPermission("platform.admin")).toBe(true);
    expect(isPlatformPermission("dashboard.view")).toBe(false);
    expect(isPlatformPermission("finance.view")).toBe(false);
    expect(isPlatformPermission(undefined)).toBe(false);
  });
});
