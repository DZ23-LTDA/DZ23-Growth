import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { describe, expect, it } from "vitest";
import { LegacyAdminRedirect, LegacyPathRedirect, LegacyPlatformAdminRedirect } from "./LegacyRouteRedirects";

function CurrentLocation() {
  const location = useLocation();
  return <span>{`${location.pathname}${location.search}${location.hash}`}</span>;
}

describe("legacy route redirects", () => {
  it("preserves a supported provider suffix, query string and hash", () => {
    render(
      <MemoryRouter initialEntries={["/settings/integrations/evolution?origem=favorito#status"]}>
        <Routes>
          <Route path="/settings/integrations/:provider" element={<LegacyPathRedirect from="/settings/integrations" to="/dashboard/configuracoes/integracoes" />} />
          <Route path="*" element={<CurrentLocation />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByText("/dashboard/configuracoes/integracoes/evolution?origem=favorito#status")).toBeInTheDocument();
  });

  it("translates an Admin Master legacy path", () => {
    render(
      <MemoryRouter initialEntries={["/admin-master/integrations"]}>
        <Routes>
          <Route path="/admin-master/*" element={<LegacyAdminRedirect />} />
          <Route path="*" element={<CurrentLocation />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByText("/dashboard/administracao/integracoes")).toBeInTheDocument();
  });

  it.each([
    ["/admin", "/dashboard/administracao/visao-geral"],
    ["/admin/marketplace?status=connected#catalogo", "/dashboard/administracao/integracoes?status=connected#catalogo"],
    ["/admin/providers", "/dashboard/administracao/servicos"],
    ["/admin/flags", "/dashboard/administracao/automacao"],
  ])("converges the obsolete platform admin route %s into the real console", (source, target) => {
    render(
      <MemoryRouter initialEntries={[source]}>
        <Routes>
          <Route path="/admin/*" element={<LegacyPlatformAdminRedirect />} />
          <Route path="/admin" element={<LegacyPlatformAdminRedirect />} />
          <Route path="*" element={<CurrentLocation />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByText(target)).toBeInTheDocument();
  });
});
