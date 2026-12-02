import { describe, expect, it } from "vitest";

import { SALES_SETTINGS_PATH, SETTINGS_PAGE_LINKS, visibleSettingsPageLinks } from "./settings-navigation";

/**
 * F2-G4: "Vendas" é página própria de Configurações (tabelas de preço, vendedores, regras de
 * comissão e numeração). A entrada aparece para quem vê as configurações (`settings.view`), o mesmo
 * que a rota exige; gravar continua exigindo `settings.edit` no servidor.
 */
describe("Configurações › Vendas (F2-G4)", () => {
  it("tem a entrada com o caminho canônico e settings.view", () => {
    expect(SETTINGS_PAGE_LINKS).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "vendas",
        label: "Vendas",
        to: SALES_SETTINGS_PATH,
        group: "Conta e empresa",
        access: { resource: "settings", action: "view" },
      }),
    ]));
    expect(SALES_SETTINGS_PATH).toBe("/dashboard/configuracoes/vendas");
  });

  it("só aparece para quem vê as configurações", () => {
    const ids = (can: (resource: string, action?: string) => boolean) =>
      visibleSettingsPageLinks(can).map((link) => link.id);
    expect(ids(() => true)).toContain("vendas");
    expect(ids((resource) => resource !== "settings")).not.toContain("vendas");
  });
});
