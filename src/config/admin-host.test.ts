import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import * as adminHost from "./admin-host";
import { configuredAdminMasterHost } from "./runtime";

/*
 * F3-FIX9 (item 7; FIX8 junções §6): a validação de hostname PURO do Admin Master mora em admin-host.ts (sem
 * import.meta.env, roda no Node) e vale no app (runtime.ts) e no build (vite.config.ts). VITE_ADMIN_HOST inválido cai
 * no host de produção e AVISA no console (antes caía calado; no build, nem validava).
 */
type AdminHostModule = typeof adminHost & {
  pureAdminHostname?: (raw: string | undefined) => string | null;
  resolveAdminMasterHost?: (raw: string | undefined, warn?: (message: string) => void) => string;
};
const mod = adminHost as AdminHostModule;

afterEach(() => vi.restoreAllMocks());

describe("F3-FIX9: host do Admin Master validado no app e no build", () => {
  it("pureAdminHostname aceita só hostname puro com dois rótulos ou mais", () => {
    expect(typeof mod.pureAdminHostname).toBe("function");
    expect(mod.pureAdminHostname?.(" ADM.dz23.localhost ")).toBe("adm.dz23.localhost");
    for (const bad of ["evil.example/x", "https://adm.dz23.com.br", "adm.dz23.com.br:8443", "localhost", "", undefined, "a..b", "-x.com"]) {
      expect(mod.pureAdminHostname?.(bad), String(bad)).toBeNull();
    }
  });

  it("valor inválido cai no padrão e avisa no console (vazio/ausente cai calado)", () => {
    const warn = vi.fn();
    expect(mod.resolveAdminMasterHost?.("evil.example/x", warn)).toBe(adminHost.DEFAULT_ADMIN_MASTER_HOST);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/VITE_ADMIN_HOST/u);
    expect(mod.resolveAdminMasterHost?.(undefined, warn)).toBe(adminHost.DEFAULT_ADMIN_MASTER_HOST);
    expect(mod.resolveAdminMasterHost?.("  ", warn)).toBe(adminHost.DEFAULT_ADMIN_MASTER_HOST);
    expect(mod.resolveAdminMasterHost?.("adm.dz23.localhost", warn)).toBe("adm.dz23.localhost");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("o app (runtime.ts) avisa no console quando VITE_ADMIN_HOST é inválido (fora da suíte de testes)", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubEnv("MODE", "development");
    try {
      expect(configuredAdminMasterHost("host-invalido-fix9.example:9999")).toBe(adminHost.DEFAULT_ADMIN_MASTER_HOST);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
    spy.mockClear();
    expect(configuredAdminMasterHost("host-invalido-fix9.example:9999")).toBe(adminHost.DEFAULT_ADMIN_MASTER_HOST);
    expect(spy).not.toHaveBeenCalled();
  });

  it("o build (vite.config.ts) usa a mesma validação (não mais o trim/lowercase sem conferir)", () => {
    const text = readFileSync(resolve(process.cwd(), "vite.config.ts"), "utf8");
    expect(text).toMatch(/resolveAdminMasterHost\(/u);
    expect(text).not.toMatch(/configured\?\.trim\(\)\.toLowerCase\(\) \|\| DEFAULT_ADMIN_MASTER_HOST/u);
  });
});
