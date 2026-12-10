import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import * as adminMasterPath from "@/components/routing/admin-master-path";
import { configuredAdminMasterHost, isAdminMasterHost } from "@/config/runtime";

/*
 * F3-FIX8 (F): host do Admin Master e redirecionamento.
 *   - `VITE_ADMIN_HOST` só vale como hostname puro (sem esquema, porta, caminho, usuário ou espaço); inválido cai em
 *     adm.dz23.com.br — o redirect monta https://<host> e um valor como "evil.example/x" ou "https://..." viraria
 *     outro destino. `isAdminMasterHost` usa a MESMA regra.
 *   - o destino no host do admin mantém consulta (?...) e âncora (#...) do endereço antigo;
 *   - o helper do e2e espera o destino FINAL (host do admin ou a página de desenvolvimento), não a URL inicial.
 */
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("F3-FIX8 (F): VITE_ADMIN_HOST só como hostname puro", () => {
  it.each([
    ["adm.dz23.localhost", "adm.dz23.localhost"],
    ["  ADM.DZ23.COM.BR  ", "adm.dz23.com.br"],
    ["adm-1.exemplo.com.br", "adm-1.exemplo.com.br"],
  ])("aceita %j → %s", (configured, expected) => {
    expect(configuredAdminMasterHost(configured)).toBe(expected);
  });

  it.each([
    "https://adm.dz23.com.br",
    "adm.dz23.com.br:8443",
    "adm.dz23.com.br/painel",
    "evil.example/adm.dz23.com.br",
    "adm.dz23.com.br?x=1",
    "adm.dz23.com.br#x",
    "user@evil.example",
    "//evil.example",
    "adm dz23.com.br",
    "adm..dz23.com.br",
    "-adm.dz23.com.br",
    "adm-.dz23.com.br",
    "adm.dz23.com.br.",
    "a".repeat(64) + ".dz23.com.br",
    "",
    "   ",
  ])("recusa %j e cai em adm.dz23.com.br", (configured) => {
    expect(configuredAdminMasterHost(configured)).toBe("adm.dz23.com.br");
  });

  it("isAdminMasterHost usa a mesma validação (configuração inválida = host de produção)", () => {
    expect(isAdminMasterHost("adm.dz23.com.br", "https://evil.example")).toBe(true);
    expect(isAdminMasterHost("evil.example", "https://evil.example")).toBe(false);
    expect(isAdminMasterHost("adm.dz23.com.br", "adm.dz23.com.br:8443")).toBe(true);
    expect(isAdminMasterHost("adm.dz23.localhost", " ADM.dz23.localhost ")).toBe(true);
    vi.stubEnv("VITE_ADMIN_HOST", "evil.example/x");
    expect(configuredAdminMasterHost()).toBe("adm.dz23.com.br");
    expect(isAdminMasterHost("adm.dz23.com.br")).toBe(true);
    expect(isAdminMasterHost("evil.example")).toBe(false);
  });
});

describe("F3-FIX8 (F): destino no host do admin com consulta e âncora", () => {
  it("adminMasterTargetFor: caminho traduzido + ?consulta + #âncora (o que não começa com ? ou # não entra)", () => {
    const target = (adminMasterPath as Record<string, unknown>).adminMasterTargetFor as
      | ((location: { pathname: string; search: string; hash: string }) => string)
      | undefined;
    expect(typeof target).toBe("function");
    expect(target!({ pathname: "/dashboard/administracao/usuarios", search: "?pagina=2", hash: "#lista" })).toBe("/usuarios?pagina=2#lista");
    expect(target!({ pathname: "/admin-master/users", search: "?q=acme", hash: "" })).toBe("/usuarios?q=acme");
    expect(target!({ pathname: "/admin/marketplace", search: "", hash: "#catalogo" })).toBe("/integracoes#catalogo");
    expect(target!({ pathname: "/admin", search: "", hash: "" })).toBe("/visao-geral");
    expect(target!({ pathname: "/admin", search: "x=1", hash: "y" })).toBe("/visao-geral");
  });
});

describe("F3-FIX8 (F): helper do e2e espera o destino final", () => {
  const helper = readFileSync(resolve(process.cwd(), "e2e/helpers/admin-master-host.ts"), "utf8");

  it("o expect.poll não casa mais com a URL inicial (/admin-master, /admin, /dashboard/administracao)", () => {
    // Antes: a regex aceitava o próprio caminho antigo, então o poll passava na hora, antes do redirect.
    expect(helper).not.toMatch(/\|\/\(dashboard\/administracao\|admin-master\|admin\)\(\/\|\$\)/u);
    expect(helper).toMatch(/expect\s*\.poll\(/u);
    // O poll espera um dos dois destinos reais: o host do admin OU o título da página de desenvolvimento.
    expect(helper).toMatch(/onAdminHost\.test\(page\.url\(\)\)/u);
    expect(helper).toMatch(/Admin Master tem endereço próprio/u);
  });
});
