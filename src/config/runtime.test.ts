import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_ADMIN_MASTER_HOST, isAdminMasterHost, resolveApiMode, resolveApiUrl } from "./runtime";

describe("runtime API mode", () => {
  it("forces the REST API in production even when mock is configured", () => {
    expect(resolveApiMode({ PROD: true, VITE_API_MODE: "mock" })).toBe("api");
    expect(resolveApiMode({ PROD: true })).toBe("api");
  });

  it("defaults to the REST API outside production and keeps local fixtures opt-in", () => {
    expect(resolveApiMode({ PROD: false })).toBe("api");
    expect(resolveApiMode({ PROD: false, VITE_API_MODE: "mock" })).toBe("mock");
    expect(resolveApiMode({ PROD: false, VITE_API_MODE: "local" })).toBe("mock");
  });

  it("accepts API aliases outside production", () => {
    expect(resolveApiMode({ PROD: false, VITE_API_MODE: "api" })).toBe("api");
    expect(resolveApiMode({ PROD: false, VITE_API_MODE: "rest" })).toBe("api");
    expect(resolveApiMode({ PROD: false, VITE_API_MODE: "http" })).toBe("api");
  });

  it("uses a valid API URL without trailing slash", () => {
    expect(resolveApiUrl({ PROD: true, VITE_API_URL: "https://api.dz23.com.br/" })).toBe("https://api.dz23.com.br");
    expect(resolveApiUrl({ PROD: false, VITE_API_URL: "http://localhost:3333/" })).toBe("http://localhost:3333");
  });

  it("falls back to the official API URL in production when the env is empty or invalid", () => {
    expect(resolveApiUrl({ PROD: true })).toBe("https://api.dz23.com.br");
    expect(resolveApiUrl({ PROD: true, VITE_API_URL: "" })).toBe("https://api.dz23.com.br");
    expect(resolveApiUrl({ PROD: true, VITE_API_URL: "api.dz23.com.br" })).toBe("https://api.dz23.com.br");
  });

  it("falls back to the official API URL outside production when API mode is active", () => {
    expect(resolveApiUrl({ PROD: false })).toBe("https://api.dz23.com.br");
    expect(resolveApiUrl({ PROD: false, VITE_API_URL: "api.dz23.com.br" })).toBe("https://api.dz23.com.br");
    expect(resolveApiUrl({ PROD: false, VITE_API_MODE: "api", VITE_API_URL: "" })).toBe("https://api.dz23.com.br");
  });

  it("keeps an empty API URL only for explicit mock/local mode without a valid URL", () => {
    expect(resolveApiUrl({ PROD: false, VITE_API_MODE: "mock" })).toBe("");
    expect(resolveApiUrl({ PROD: false, VITE_API_MODE: "local", VITE_API_URL: "api.dz23.com.br" })).toBe("");
  });
});

describe("Admin Master host", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // F0-B8: o caminho padrão (sem 2º argumento) lê import.meta.env.VITE_ADMIN_HOST na hora da chamada.
  it("F0-B8: sem argumento, usa VITE_ADMIN_HOST de import.meta.env", () => {
    vi.stubEnv("VITE_ADMIN_HOST", "adm.dz23.localhost");
    expect(isAdminMasterHost("adm.dz23.localhost")).toBe(true);
    expect(isAdminMasterHost("adm.dz23.com.br")).toBe(false);
  });

  it("F0-B8: sem argumento e sem VITE_ADMIN_HOST, cai no host de produção", () => {
    vi.stubEnv("VITE_ADMIN_HOST", undefined);
    expect(import.meta.env.VITE_ADMIN_HOST).toBeUndefined();
    expect(isAdminMasterHost("adm.dz23.com.br")).toBe(true);
    expect(isAdminMasterHost("adm.dz23.localhost")).toBe(false);
  });

  it("F0-B8: sem argumento e VITE_ADMIN_HOST em branco, cai no host de produção", () => {
    vi.stubEnv("VITE_ADMIN_HOST", "   ");
    expect(isAdminMasterHost("adm.dz23.com.br")).toBe(true);
  });

  it("recognizes the production Admin Master host by default", () => {
    // F0-B7: o host configurado vai explícito; o teste não depende do .env local (VITE_ADMIN_HOST).
    expect(isAdminMasterHost("adm.dz23.com.br", DEFAULT_ADMIN_MASTER_HOST)).toBe(true);
  });

  it("does not treat the customer app host as the Admin Master", () => {
    expect(isAdminMasterHost("app.dz23.com.br", DEFAULT_ADMIN_MASTER_HOST)).toBe(false);
    expect(isAdminMasterHost("localhost", DEFAULT_ADMIN_MASTER_HOST)).toBe(false);
  });

  it("uses the configured host on the local machine", () => {
    expect(isAdminMasterHost("adm.dz23.localhost", "adm.dz23.localhost")).toBe(true);
    expect(isAdminMasterHost("adm.dz23.com.br", "adm.dz23.localhost")).toBe(false);
    expect(isAdminMasterHost("app.dz23.localhost", "adm.dz23.localhost")).toBe(false);
  });

  it("compares hostnames case-insensitively and ignores surrounding spaces in the setting", () => {
    expect(isAdminMasterHost("ADM.DZ23.COM.BR", DEFAULT_ADMIN_MASTER_HOST)).toBe(true);
    expect(isAdminMasterHost("adm.dz23.localhost", " ADM.dz23.localhost ")).toBe(true);
  });

  it("falls back to the production host when the setting is empty", () => {
    expect(isAdminMasterHost("adm.dz23.com.br", "")).toBe(true);
    expect(isAdminMasterHost("", "")).toBe(false);
  });

  it("F0-B7: o host padrão do Admin mora numa constante só, usada pelo app e pelo build", () => {
    const root = path.resolve(__dirname, "../..");
    const vite = readFileSync(path.join(root, "vite.config.ts"), "utf8");
    const runtime = readFileSync(path.join(root, "src/config/runtime.ts"), "utf8");
    expect(vite).not.toMatch(/const DEFAULT_ADMIN_MASTER_HOST\s*=/u);
    expect(vite).toContain('from "./src/config/admin-host"');
    expect(runtime).not.toMatch(/const DEFAULT_ADMIN_MASTER_HOST\s*=/u);
    expect(runtime).toContain('from "./admin-host"');
    expect(DEFAULT_ADMIN_MASTER_HOST).toBe("adm.dz23.com.br");
  });
});
