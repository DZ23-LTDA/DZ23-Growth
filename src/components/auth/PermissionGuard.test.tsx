import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import type { Permission, User } from "@/types/auth";
import { PermissionGuard } from "./PermissionGuard";

const state = vi.hoisted(() => ({
  loading: false,
  user: null as User | null,
}));

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: state.user, loading: state.loading }),
}));

function renderGuard(permission: Permission = "settings.view") {
  render(
    <MemoryRouter>
      <PermissionGuard permission={permission}>
        <div>conteúdo protegido</div>
      </PermissionGuard>
    </MemoryRouter>,
  );
}

describe("PermissionGuard", () => {
  it("does not flash access denied while the authoritative session is loading", () => {
    state.loading = true;
    state.user = null;

    renderGuard();

    expect(screen.getByRole("status")).toHaveTextContent("Carregando permissões");
    expect(screen.queryByText("Acesso negado")).not.toBeInTheDocument();
  });

  it("allows the hydrated user when the required permission is present", () => {
    state.loading = false;
    state.user = {
      id: "owner",
      name: "Administrador",
      email: "owner@example.test",
      role: "super_admin",
      permissions: [],
    };

    renderGuard();

    expect(screen.getByText("conteúdo protegido")).toBeInTheDocument();
  });

  it("denies a hydrated user without the required permission", () => {
    state.loading = false;
    state.user = {
      id: "member",
      name: "Membro",
      email: "member@example.test",
      role: "employee",
      permissions: [],
    };

    renderGuard();

    expect(screen.getByText("Acesso negado")).toBeInTheDocument();
    expect(screen.queryByText("conteúdo protegido")).not.toBeInTheDocument();
  });
});
