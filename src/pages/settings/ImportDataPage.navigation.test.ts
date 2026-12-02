import { describe, expect, it } from "vitest";
import { IMPORT_DATA_PATH, SETTINGS_PAGE_LINKS, visibleSettingsPageLinks } from "./settings-navigation";

describe("Configurações › Importar dados (F2-G7)", () => {
  it("entrada com o caminho canônico e data_imports.create", () => {
    expect(IMPORT_DATA_PATH).toBe("/dashboard/configuracoes/importar-dados");
    expect(SETTINGS_PAGE_LINKS).toEqual(expect.arrayContaining([expect.objectContaining({ id: "importar-dados", label: "Importar dados", to: IMPORT_DATA_PATH, access: { resource: "data_imports", action: "create" } })]));
  });
  it("só aparece para quem pode importar", () => {
    const ids = (can: (r: string, a?: string) => boolean) => visibleSettingsPageLinks(can).map((l) => l.id);
    expect(ids(() => true)).toContain("importar-dados");
    expect(ids((r, a) => !(r === "data_imports" && a === "create"))).not.toContain("importar-dados");
  });
});
