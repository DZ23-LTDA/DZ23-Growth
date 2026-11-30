import { describe, expect, it } from "vitest";
import { featureForModule, featureForNavItem, isPlatformBypassRole } from "./licenseFeatures";
import { MODULES } from "@/stores/modulesStore";

describe("billing license feature mapping", () => {
  it("maps operational modules to backend feature keys", () => {
    expect(featureForModule("whatsapp")).toBe("whatsapp.evolution");
    expect(featureForModule("automations")).toBe("automations.core");
    // api.public, não integrations.core: a API pública é vendida a partir do
    // Business e Integrações a partir do Professional. Uma única chave servindo
    // duas faixas comerciais era o que liberava a API no Professional.
    expect(featureForModule("api-dev")).toBe("api.public");
    expect(featureForModule("sofia-ai")).toBe("sofia.ai");
    expect(featureForModule("knowledge-base")).toBe("sofia.memory");
    // Mesma separação: PDV é vendido a partir do Business, Contratos a partir
    // do Professional. Compartilhavam modules.premium e o PDV vazava.
    expect(featureForModule("pos")).toBe("modules.business");
    expect(featureForModule("finance")).toBe("modules.business");
    expect(featureForModule("contracts")).toBe("modules.premium");
    expect(featureForModule("telefone-ia")).toBeUndefined();
    expect(featureForModule("unknown")).toBeUndefined();
  });

  it("maps every premium marketplace module to an authoritative billing feature", () => {
    const unmapped = MODULES.filter((module) => module.pricing === "premium" && !featureForModule(module.id));
    expect(unmapped).toEqual([]);
  });

  it("maps navigation items by id before marketplace module id", () => {
    expect(featureForNavItem({ id: "whatsapp-providers", requiredModule: "whatsapp" })).toBe("whatsapp.evolution");
    expect(featureForNavItem({ id: "agents", requiredModule: "agents" })).toBe("sofia.ai");
  });

  it("keeps platform owner and super admin as license bypass roles", () => {
    expect(isPlatformBypassRole("platform_owner")).toBe(true);
    expect(isPlatformBypassRole("super_admin")).toBe(true);
    expect(isPlatformBypassRole("admin")).toBe(false);
    expect(isPlatformBypassRole("employee", true)).toBe(true);
  });
});
