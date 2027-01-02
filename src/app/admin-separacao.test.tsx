import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, matchRoutes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { NAVIGATION, NAV_GROUPS } from "@/config/navigation";
import { AdminMasterHostRedirect } from "@/components/routing/AdminMasterHostRedirect";
import { adminMasterPathFor } from "@/components/routing/admin-master-path";
import { configuredAdminMasterHost } from "@/config/runtime";
import { deriveRouterRouteInventory } from "../../scripts/lib/router-route-inventory.mjs";

/**
 * ADM-SEP (pedido da dona em 08/12/2026): "o painel do adm master do dz23 deve ficar em domínio
 * separado". O app comum não registra as rotas do Admin Master nem mostra o grupo da plataforma;
 * quem abre um endereço antigo é mandado ao host do admin (em dev, uma página explica o endereço),
 * sem carregar dado nenhum. A autorização do servidor continua valendo em qualquer host.
 */
const read = (path: string) => readFileSync(resolve(process.cwd(), path), "utf8");

afterEach(() => {
  vi.unstubAllEnvs();
  // F3-FIX7a: espião que um teste esqueça de restaurar (ex.: fetch) não vaza para o próximo.
  vi.restoreAllMocks();
});

/** Todos os .ts/.tsx de src (sem testes), com o caminho relativo em barras normais. */
function sourceFiles(dir = "src"): string[] {
  return readdirSync(resolve(process.cwd(), dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/u.test(entry.name) && !/\.test\.(ts|tsx)$/u.test(entry.name) ? [path] : [];
  });
}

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

  // F3-FIX7a (DeepSeek ADM-SEP): o PlatformShell usa caminhos na raiz ("/usuarios"); montado no host da empresa,
  // os links cairiam nas telas do app comum. A garantia é estrutural e este teste a trava: só a raiz do Admin
  // Master monta o shell, e essa raiz só carrega pelo build do admin ou, no build comum, em dev no host do admin.
  it("o PlatformShell só é montado pela raiz do Admin Master, e essa raiz nunca carrega no host da empresa", () => {
    const files = sourceFiles();
    const mountsShell = files.filter((file) => file !== "src/components/platform-admin/PlatformShell.tsx"
      && file !== "src/components/platform-admin/index.ts"
      && /PlatformShell\b/u.test(read(file).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gmu, "")));
    expect(mountsShell).toEqual(["src/app/AdminMasterRoot.tsx"]);
    // O barril do platform-admin exporta o shell, mas ninguém do app comum importa o shell por ele.
    const viaBarrel = files.filter((file) => /from "@\/components\/platform-admin"/u.test(read(file)) && /\bPlatformShell\b/u.test(read(file)));
    expect(viaBarrel).toEqual([]);
    const loadsAdminRoot = files.filter((file) => /AdminMasterRoot"/u.test(read(file)));
    expect(loadsAdminRoot.sort()).toEqual(["src/app/admin-main.tsx", "src/app/main.tsx"]);
    // No build comum, o import dinâmico da raiz fica atrás de DEV E do host do admin (nunca no host da empresa).
    expect(read("src/app/main.tsx")).toMatch(/import\.meta\.env\.DEV && isAdminMasterHost\(window\.location\.hostname\)[\s\S]{0,200}import\("\.\/AdminMasterRoot"\)/u);
    // O admin-main.tsx é a entrada só do build do admin (admin.html).
    expect(read("admin.html")).toMatch(/src\/app\/admin-main\.tsx/u);
    expect(read("index.html")).not.toMatch(/admin-main/u);
  });
});

describe("F3-FIX7a: inventário de rotas do Admin Master com filhos aninhados", () => {
  // A assinatura pública (d.mts) só declara o 1º argumento; os outros dois são as fontes injetáveis do teste.
  const derive = deriveRouterRouteInventory;
  const routerSource = read("src/app/router.tsx");

  it("um filho com children próprio não corta a lista: irmãos depois dele e netos (com o prefixo) entram", () => {
    const adminRoot = `
const router = createBrowserRouter([
  { path: "/auth/login", element: <LoginPage /> },
  {
    path: "/",
    element: <ProtectedRoute><AdminMasterPlatformShell /></ProtectedRoute>,
    children: [
      { index: true, element: <Navigate to="/visao-geral" replace /> },
      { path: "visao-geral", element: <OverviewPage /> },
      {
        path: "empresas",
        element: <Outlet />,
        children: [
          { index: true, element: <CompaniesPage /> },
          { path: "detalhe", element: <CompanyPage filtros={{ ativos: [1, 2] }} /> },
        ],
      },
      // comentário com "], ainda dentro" não fecha o bloco
      { path: "usuarios", element: <UsersPage titulo="Usuários [todos]" /> },
    ],
  },
  { path: "*", element: <NotFoundPage /> },
]);`;
    const admin = derive(routerSource, undefined, adminRoot).filter((route) => route.scope === "admin").map((route) => route.path).sort();
    expect(admin).toEqual(["/empresas", "/empresas/detalhe", "/usuarios", "/visao-geral"]);
  });

  it("a raiz real do Admin Master continua inteira (as 21 telas do menu)", () => {
    const admin = derive(routerSource).filter((route) => route.scope === "admin").map((route) => route.path);
    expect(admin).toHaveLength(21);
    expect(admin).toEqual(expect.arrayContaining(["/visao-geral", "/usuarios", "/o-que-parou", "/configuracoes"]));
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
