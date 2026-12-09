import { describe, expect, it } from "vitest";
import { MENU_SETTINGS_PATH, normalizeSettingsSection } from "./settings/settings-navigation";
import { NAVIGATION } from "@/config/navigation";
import { APP_ROUTES } from "@/config/routes";

const valid = new Set(["perfil", "seguranca", "notificacoes"]);
const normalizeSection = (value: unknown) => normalizeSettingsSection(value, valid, "perfil");

describe("SettingsPage notification navigation", () => {
  it("consolidates legacy push and webhook links in the notification center", () => {
    expect(normalizeSection("push")).toBe("notificacoes");
    expect(normalizeSection("webhooks")).toBe("notificacoes");
    expect(normalizeSection("notificacoes")).toBe("notificacoes");
  });

  it("keeps unknown sections fail-closed on the profile section", () => {
    expect(normalizeSection("unknown-section")).toBe("perfil");
  });

  it("provides direct canonical destinations for account, company, and team settings", () => {
    expect(APP_ROUTES.accountSettings).toBe("/dashboard/configuracoes?section=perfil");
    expect(APP_ROUTES.companySettings).toBe("/dashboard/configuracoes?section=empresa");
    expect(APP_ROUTES.teamSettings).toBe("/dashboard/configuracoes?section=equipe");
  });

  it("FIX-TELAS2 item 5: o endereço de Configurações › Menu abre a seção 'menu'", () => {
    expect(MENU_SETTINGS_PATH).toBe("/dashboard/configuracoes?section=menu");
    expect(normalizeSettingsSection("menu", new Set(["perfil", "menu"]), "perfil")).toBe("menu");
  });

  it("keeps the integrator contract available without duplicating it in the sidebar", () => {
    // F1-A1: o menu vem do registro único e o Integrador vive dentro de Configurações.
    expect(APP_ROUTES.integrations).toBe("/dashboard/configuracoes/integracoes");
    expect(NAVIGATION.some((item) => item.path === APP_ROUTES.integrations)).toBe(false);
  });
});
