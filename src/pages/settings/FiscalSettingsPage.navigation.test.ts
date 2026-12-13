import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { FISCAL_SETUP_PATH } from "@/features/fiscal/paths";

import { FISCAL_SETTINGS_PATH, SETTINGS_PAGE_LINKS, visibleSettingsPageLinks } from "./settings-navigation";

/**
 * F4-I5: "Fiscal e certificado" é página própria de Configurações. A entrada aparece para quem vê as configurações fiscais
 * (`fiscal_setup.view`, o mesmo que a rota exige); gravar, trocar para produção e ligar o envio automático são conferidos pelo
 * servidor (`edit` e `approve`). Os avisos da lista de notas e o botão "Configure a emissão" apontam para este endereço.
 */
describe("Configurações › Fiscal (F4-I5)", () => {
  it("tem a entrada com o caminho canônico e fiscal_setup.view", () => {
    expect(SETTINGS_PAGE_LINKS).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "fiscal", label: "Fiscal e certificado", to: FISCAL_SETTINGS_PATH, group: "Operação", access: { resource: "fiscal_setup", action: "view" } }),
    ]));
    expect(FISCAL_SETTINGS_PATH).toBe("/dashboard/configuracoes/fiscal");
    expect(FISCAL_SETUP_PATH).toBe(FISCAL_SETTINGS_PATH);
  });

  it("só aparece para quem vê as configurações fiscais", () => {
    const ids = (can: (resource: string, action?: string) => boolean) => visibleSettingsPageLinks(can).map((link) => link.id);
    expect(ids(() => true)).toContain("fiscal");
    expect(ids((resource) => resource !== "fiscal_setup")).not.toContain("fiscal");
  });

  it("a rota está no roteador, protegida por fiscal_setup.view", () => {
    const router = readFileSync("src/app/router.tsx", "utf8");
    expect(router).toMatch(/protectedRoute\("dashboard\/configuracoes\/fiscal", <FiscalSettingsPage \/>, \{ access: \{ resource: "fiscal_setup", action: "view" \} \}\)/u);
  });
});
