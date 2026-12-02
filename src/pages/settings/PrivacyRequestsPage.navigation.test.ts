import { describe, expect, it } from "vitest";

import { PRIVACY_REQUESTS_PATH, SETTINGS_PAGE_LINKS, visibleSettingsPageLinks } from "./settings-navigation";

describe("Configurações › Pedidos de titulares (F2-H4)", () => {
  it("tem a entrada com o caminho canônico e privacy_requests.view", () => {
    expect(SETTINGS_PAGE_LINKS).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "privacidade-titulares",
        label: "Pedidos de titulares (LGPD)",
        to: PRIVACY_REQUESTS_PATH,
        group: "Segurança e privacidade",
        access: { resource: "privacy_requests", action: "view" },
      }),
    ]));
    expect(PRIVACY_REQUESTS_PATH).toBe("/dashboard/configuracoes/privacidade-titulares");
  });

  it("só aparece para quem vê os pedidos", () => {
    const ids = (can: (resource: string, action?: string) => boolean) => visibleSettingsPageLinks(can).map((link) => link.id);
    expect(ids(() => true)).toContain("privacidade-titulares");
    expect(ids((resource) => resource !== "privacy_requests")).not.toContain("privacidade-titulares");
  });
});
