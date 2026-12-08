import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/platform-admin/usePlatformOwnerAccess", () => ({
  usePlatformOwnerAccess: () => false,
}));

describe("PlatformGate", () => {
  it("renders an accessible main landmark for unauthorized Admin Master users", async () => {
    const { PlatformGate } = await import("./PlatformGate");

    render(
      <MemoryRouter>
        <PlatformGate>
          <div>conteúdo protegido</div>
        </PlatformGate>
      </MemoryRouter>,
    );

    const main = screen.getByRole("main");
    expect(main).toHaveTextContent("Área restrita ao Dono da Plataforma");
    expect(screen.getByRole("heading", {
      name: "Área restrita ao Dono da Plataforma",
      level: 1,
    })).toBeInTheDocument();
    expect(screen.queryByRole("heading", {
      name: "Área restrita ao Dono da Plataforma",
      level: 2,
    })).not.toBeInTheDocument();
    expect(screen.queryByText("conteúdo protegido")).not.toBeInTheDocument();
    // ADM-SEP: a tela fala do papel pelo nome que a dona usa, sem identificador técnico.
    expect(main).toHaveTextContent("Só o Dono da Plataforma DZ23 entra aqui.");
    expect(main).not.toHaveTextContent(/platform_owner|super_admin|Super Admin/u);
  });

  // ADM-SEP: o gate só existe no domínio do Admin Master; a regra abaixo protege qualquer
  // tela que já tenha um <main> em volta.
  // F0-E1 (e2e authenticated-users na pilha local): dentro do AppShell (/dashboard/administracao) já
  // existe um <main>; o gate não pode abrir um segundo marco principal (dois <main> na página).
  it("dentro do AppShell não cria um segundo main", async () => {
    const { PlatformGate } = await import("./PlatformGate");
    const { MainLandmarkProvider } = await import("@/components/layout/main-landmark");

    render(
      <MemoryRouter>
        <main>
          <MainLandmarkProvider>
            <PlatformGate>
              <div>conteúdo protegido</div>
            </PlatformGate>
          </MainLandmarkProvider>
        </main>
      </MemoryRouter>,
    );

    expect(screen.getAllByRole("main")).toHaveLength(1);
    expect(screen.getByRole("main")).toHaveTextContent("Área restrita ao Dono da Plataforma");
    expect(screen.getByRole("heading", { name: "Área restrita ao Dono da Plataforma", level: 1 })).toBeInTheDocument();
  });
});
