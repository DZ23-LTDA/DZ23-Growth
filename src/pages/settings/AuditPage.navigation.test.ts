import { describe, expect, it } from "vitest";

import { AUDIT_PATH, SETTINGS_PAGE_LINKS, visibleSettingsPageLinks } from "./settings-navigation";

/**
 * F1-D4: "Auditoria" é página própria de Configurações, no grupo "Segurança e privacidade". A
 * entrada só aparece para quem o servidor deixa ver a auditoria (`audit.view`), o mesmo que a rota
 * e o `GET /api/audit` exigem.
 */
describe("Configurações › Auditoria (F1-D4)", () => {
  it("tem a entrada no grupo Segurança e privacidade, com o caminho canônico e audit.view", () => {
    expect(SETTINGS_PAGE_LINKS).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "auditoria",
        label: "Auditoria",
        to: AUDIT_PATH,
        group: "Segurança e privacidade",
        access: { resource: "audit", action: "view" },
      }),
    ]));
    expect(AUDIT_PATH).toBe("/dashboard/configuracoes/auditoria");
  });

  it("só aparece para quem pode ver a auditoria", () => {
    const ids = (can: (resource: string, action?: string) => boolean) =>
      visibleSettingsPageLinks(can).map((link) => link.id);
    expect(ids(() => true)).toContain("auditoria");
    expect(ids((resource) => resource !== "audit")).not.toContain("auditoria");
  });
});
