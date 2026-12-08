import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { AdminMasterHostRedirect } from "./AdminMasterHostRedirect";
import { LegacyPathRedirect } from "./LegacyRouteRedirects";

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

  // ADM-SEP: os endereços antigos do Admin Master não convergem mais para dentro do app comum;
  // saem para o host próprio (no build de produção, sem passar pelo console dentro do painel).
  it.each([
    ["/admin-master/integrations", "https://adm.dz23.com.br/integracoes"],
    ["/admin", "https://adm.dz23.com.br/visao-geral"],
    ["/admin/marketplace?status=connected#catalogo", "https://adm.dz23.com.br/integracoes?status=connected#catalogo"],
    ["/admin/providers", "https://adm.dz23.com.br/servicos"],
    ["/admin/flags", "https://adm.dz23.com.br/automacao"],
  ])("sends the obsolete platform admin route %s to the Admin Master host", (source, target) => {
    vi.stubEnv("VITE_ADMIN_HOST", undefined);
    const navigateAway = vi.fn();
    render(
      <MemoryRouter initialEntries={[source]}>
        <Routes>
          <Route path="/admin-master/*" element={<AdminMasterHostRedirect production navigateAway={navigateAway} />} />
          <Route path="/admin/*" element={<AdminMasterHostRedirect production navigateAway={navigateAway} />} />
          <Route path="*" element={<CurrentLocation />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(navigateAway).toHaveBeenCalledWith(target);
    expect(screen.queryByText(/dashboard\/administracao/u)).not.toBeInTheDocument();
    vi.unstubAllEnvs();
  });
});
