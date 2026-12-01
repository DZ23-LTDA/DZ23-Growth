import { describe, expect, it } from "vitest";

import { ACCESS_PROFILES_PATH, SETTINGS_PAGE_LINKS, visibleSettingsPageLinks } from "./settings-navigation";

/**
 * F1-C5: "Usuários e perfis" é uma página própria de Configurações (não mais a seção "Papéis e
 * permissões" com a matriz no navegador). A entrada só aparece para quem o servidor deixa
 * gerenciar usuários (`users.edit`), o mesmo que a rota exige.
 */
describe("Configurações › Usuários e perfis (F1-C5)", () => {
  it("tem a entrada com o caminho canônico e o acesso exigido pelo servidor", () => {
    expect(SETTINGS_PAGE_LINKS).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "usuarios-e-perfis",
        label: "Usuários e perfis",
        to: ACCESS_PROFILES_PATH,
        access: { resource: "users", action: "edit" },
      }),
    ]));
    expect(ACCESS_PROFILES_PATH).toBe("/dashboard/configuracoes/usuarios-e-perfis");
  });

  it("só aparece para quem pode editar usuários", () => {
    const ids = (can: (resource: string, action?: string) => boolean) =>
      visibleSettingsPageLinks(can).map((link) => link.id);
    expect(ids(() => true)).toContain("usuarios-e-perfis");
    expect(ids((resource, action) => !(resource === "users" && action === "edit"))).not.toContain("usuarios-e-perfis");
  });
});
