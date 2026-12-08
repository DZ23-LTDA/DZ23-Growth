import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, matchRoutes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { NAVIGATION, NAV_GROUPS } from "@/config/navigation";
import { AdminMasterHostRedirect } from "@/components/routing/AdminMasterHostRedirect";
import { adminMasterPathFor } from "@/components/routing/admin-master-path";
import { configuredAdminMasterHost } from "@/config/runtime";

/**
 * ADM-SEP (pedido da dona em 08/12/2026): "o painel do adm master do dz23 deve ficar em domínio
 * separado". O app comum não registra as rotas do Admin Master nem mostra o grupo da plataforma;
 * quem abre um endereço antigo é mandado ao host do admin (em dev, uma página explica o endereço),
 * sem carregar dado nenhum. A autorização do servidor continua valendo em qualquer host.
 */
const read = (path: string) => readFileSync(resolve(process.cwd(), path), "utf8");

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("ADM-SEP: o app comum não registra o Admin Master", () => {
  it("o router comum não importa o PlatformShell nem as páginas do Admin Master", () => {
    const source = read("src/app/router.tsx");
    expect(source).not.toMatch(/PlatformShell/u);
    expect(source).not.toMatch(/@\/pages\/admin-master/u);
    expect(source).not.toMatch(/path: "dashboard\/administracao"/u);
    expect(source).not.toMatch(/SuperAdminGuard/u);
  });

  it.each([
    "/dashboard/administracao",
    "/dashboard/administracao/visao-geral",
    "/dashboard/administracao/usuarios",
    "/admin-master/overview",
    "/admin",
    "/admin/tenants",
  ])("%s cai numa rota pública de redirecionamento, fora da área autenticada", async (path) => {
    const { router } = await import("@/app/router");
    const matches = matchRoutes(router.routes, path) ?? [];
    expect(matches.length).toBe(1);
    expect(matches[0].route.path).toMatch(/^\/(dashboard\/administracao|admin-master|admin)\/\*$/u);
  });

  it("o menu comum não tem grupo nem item da plataforma", () => {
    expect(NAV_GROUPS.map((group) => group.id as string)).not.toContain("super_admin");
    expect(NAV_GROUPS.map((group) => group.label)).not.toContain("Super Admin DZ23");
    expect(NAVIGATION.some((item) => item.path.startsWith("/dashboard/administracao"))).toBe(false);
  });

  it("o build comum só carrega a raiz do Admin Master em desenvolvimento local", () => {
    const main = read("src/app/main.tsx");
    expect(main).toMatch(/import\.meta\.env\.DEV && isAdminMasterHost\(window\.location\.hostname\)/u);
  });
});

describe("ADM-SEP: endereço do Admin Master", () => {
  it.each([
    ["/dashboard/administracao", "/visao-geral"],
    ["/dashboard/administracao/", "/visao-geral"],
    ["/dashboard/administracao/usuarios", "/usuarios"],
    ["/dashboard/administracao/planos/extra", "/planos/extra"],
    ["/admin-master/integrations", "/integracoes"],
    ["/admin-master/overview", "/visao-geral"],
    ["/admin", "/visao-geral"],
    ["/admin/marketplace", "/integracoes"],
    ["/admin/providers", "/servicos"],
    ["/admin/flags", "/automacao"],
  ])("traduz %s para %s no host do admin", (from, to) => {
    expect(adminMasterPathFor(from)).toBe(to);
  });

  it("o host vem de VITE_ADMIN_HOST, com o de produção como padrão", () => {
    vi.stubEnv("VITE_ADMIN_HOST", "adm.dz23.localhost");
    expect(configuredAdminMasterHost()).toBe("adm.dz23.localhost");
    vi.stubEnv("VITE_ADMIN_HOST", "  ");
    expect(configuredAdminMasterHost()).toBe("adm.dz23.com.br");
  });

  it("em desenvolvimento, explica o endereço e não navega sozinho", () => {
    vi.stubEnv("VITE_ADMIN_HOST", "adm.dz23.localhost");
    const navigateAway = vi.fn();
    render(
      <MemoryRouter initialEntries={["/dashboard/administracao/usuarios?pagina=2#lista"]}>
        <Routes>
          <Route path="/dashboard/administracao/*" element={<AdminMasterHostRedirect production={false} navigateAway={navigateAway} />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByRole("heading", { level: 1, name: /Admin Master tem endereço próprio/u })).toBeInTheDocument();
    const link = screen.getByRole("link", { name: /adm\.dz23\.localhost/u });
    expect(link.getAttribute("href")).toMatch(/^https?:\/\/adm\.dz23\.localhost(:\d+)?\/usuarios\?pagina=2#lista$/u);
    expect(navigateAway).not.toHaveBeenCalled();
  });

  it("no build de produção, manda direto para https://adm.dz23.com.br, mantendo consulta e âncora", () => {
    vi.stubEnv("VITE_ADMIN_HOST", undefined);
    const navigateAway = vi.fn();
    render(
      <MemoryRouter initialEntries={["/admin/marketplace?status=connected#catalogo"]}>
        <Routes>
          <Route path="/admin/*" element={<AdminMasterHostRedirect production navigateAway={navigateAway} />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(navigateAway).toHaveBeenCalledOnce();
    expect(navigateAway).toHaveBeenCalledWith("https://adm.dz23.com.br/integracoes?status=connected#catalogo");
  });

  it("a página de redirecionamento não pede dado nenhum ao servidor", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    render(
      <MemoryRouter initialEntries={["/admin-master/users"]}>
        <Routes>
          <Route path="/admin-master/*" element={<AdminMasterHostRedirect production={false} navigateAway={vi.fn()} />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});
