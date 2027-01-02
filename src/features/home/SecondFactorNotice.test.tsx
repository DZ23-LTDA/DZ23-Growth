import { act, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { fakeServer } from "@/test/fake-account-server";
import { useAuthStore } from "@/stores/authStore";
import type { SecondFactorState } from "@/types/auth";

import { SecondFactorNotice } from "./SecondFactorNotice";

vi.mock("@/contexts/company-zone", () => ({ useCompanyZone: () => "America/Sao_Paulo" }));

function show(status: SecondFactorState["status"] | null, answeredAt = Date.now() - 60_000) {
  useAuthStore.getState().setSession({ secondFactor: status && { required: status !== "not_required", status, dueAt: status === "not_required" || status === "recommended" ? null : "2027-01-08T15:00:00.000Z" } });
  useAuthStore.setState({ secondFactorAt: answeredAt });
  return render(<MemoryRouter><SecondFactorNotice /></MemoryRouter>);
}

describe("aviso do prazo de proteção da conta", () => {
  afterEach(() => { act(() => useAuthStore.getState().clear()); vi.unstubAllGlobals(); });

  it("quem já ativou em outro lugar não continua vendo o aviso", async () => {
    fakeServer({ "GET /api/auth/me": { data: { secondFactor: { required: true, status: "protected", dueAt: null } } } });
    show("grace");
    await waitFor(() => expect(screen.queryByRole("region", { name: "Proteção da conta" })).toBeNull());
  });

  it("não pergunta de novo o que a abertura da página acabou de responder", async () => {
    const { requests } = fakeServer({ "GET /api/auth/me": { data: { secondFactor: { required: true, status: "grace", dueAt: "2027-01-08T15:00:00.000Z" } } } });
    show("grace", Date.now());
    await act(async () => { await Promise.resolve(); });
    expect(requests).toEqual([]);
    expect(screen.getByRole("region", { name: "Proteção da conta" })).toBeInTheDocument();
  });

  it("diz até quando e leva à segurança", () => {
    // Sem resposta, vale o que já se sabia.
    fakeServer({ "GET /api/auth/me": { status: 503, code: "X" } });
    const { container } = show("grace");
    expect(container).toHaveTextContent(/Proteja a sua conta até 08\/01\/2027/u);
    expect(screen.getByRole("link", { name: "Proteger agora" })).toHaveAttribute("href", "/dashboard/configuracoes?section=seguranca");
  });

  it("enquanto é só recomendado, convida sem data e sem ameaça", () => {
    fakeServer({ "GET /api/auth/me": { status: 503, code: "X" } });
    const { container } = show("recommended");
    expect(container).toHaveTextContent(/Por enquanto é uma recomendação: nada é bloqueado/u);
    expect(container).not.toHaveTextContent(/até \d|entra só para ativar/u);
    expect(screen.getByRole("link", { name: "Proteger agora" })).toBeInTheDocument();
  });

  it.each(["protected", "not_required", null] as const)("situação %s: nada a avisar", (status) => {
    show(status);
    expect(screen.queryByRole("region", { name: "Proteção da conta" })).toBeNull();
  });
});
