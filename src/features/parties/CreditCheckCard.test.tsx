import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";

import { CreditCheckCard } from "./CreditCheckCard";
import { apiError, apiMock, makeParty, ok, renderWithProviders, routeApi } from "@/test/parties";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake(accessState.options) };
});

const mockedApi = apiMock(api);
const PARTY = makeParty({ creditStatus: "ok" });
const CHECK = {
  id: "c1", partyId: PARTY.id, provider: "simulador", protocol: "SIM-1", checkedAt: "2026-11-20T12:00:00.000Z",
  score: 780, riskBand: "baixo", negativeRecords: { count: 0, totalCents: 0 }, protests: { count: 0, totalCents: 0 },
  lawsuits: null, bankruptcy: null, recommendation: "aprovar", createdAt: "2026-11-20T12:00:00.000Z",
};

function renderCard(overrides: { anonymized?: boolean; party?: ReturnType<typeof makeParty> } = {}) {
  const party = overrides.party ?? PARTY;
  return renderWithProviders(
    <CreditCheckCard party={party} creditStatus={overrides.anonymized ? null : party.creditStatus} anonymized={overrides.anonymized ?? false} />,
  );
}

describe("CreditCheckCard (F2-G1, consome F2-B5)", () => {
  beforeEach(() => {
    accessState.options = {};
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    routeApi(mockedApi, {
      get: (path) => {
        if (path.endsWith("/credit-checks")) return ok({ items: [CHECK] });
        throw new Error(`GET inesperado ${path}`);
      },
    });
  });

  it("sem credit_checks.view mostra só a situação: nada de histórico e nenhuma leitura de consultas", async () => {
    accessState.options = { denyActions: [["credit_checks", "view"], ["credit_checks", "create"]] };
    renderCard();
    expect(screen.getByText("Sem restrição")).toBeInTheDocument();
    expect(screen.getByText(/só a situação/u)).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Consultas de crédito anteriores" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Consultar crédito" })).not.toBeInTheDocument();
    expect(mockedApi.get).not.toHaveBeenCalled();
  });

  it("com credit_checks.view lista as consultas anteriores", async () => {
    renderCard();
    const list = await screen.findByRole("list", { name: "Consultas de crédito anteriores" });
    expect(within(list).getByText(/Aprovar/u)).toBeInTheDocument();
    expect(within(list).getByText(/780/u)).toBeInTheDocument();
  });

  it("consultar crédito pede confirmação do custo e só então envia confirmCost: true", async () => {
    const user = userEvent.setup();
    mockedApi.post.mockResolvedValue(ok({ check: CHECK, reused: false }));
    renderCard();
    await user.click(screen.getByRole("button", { name: "Consultar crédito" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Consultar crédito agora?" });
    expect(dialog).toHaveTextContent(/consulta paga/u);
    expect(mockedApi.post).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole("button", { name: "Cancelar" }));
    expect(mockedApi.post).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Consultar crédito" }));
    await user.click(await screen.findByRole("button", { name: "Confirmar e consultar" }));
    await waitFor(() => expect(mockedApi.post).toHaveBeenCalledTimes(1));
    const [path, body] = mockedApi.post.mock.calls[0]!;
    expect(path).toBe(`/api/parties/${PARTY.id}/credit-checks`);
    expect(body).toMatchObject({ confirmCost: true });
    expect((body as { idempotencyKey: string }).idempotencyKey.length).toBeGreaterThanOrEqual(8);
    expect(body).not.toHaveProperty("force");
    expect(await screen.findByText(/Consulta feita/u)).toBeInTheDocument();
  });

  it("sem provedor configurado mostra \"Pronto, aguardando credencial\"", async () => {
    const user = userEvent.setup();
    mockedApi.post.mockRejectedValue(apiError(503, "CREDIT_PROVIDER_NOT_CONFIGURED", "A consulta de crédito está pronta e aguarda a credencial do provedor."));
    renderCard();
    await user.click(screen.getByRole("button", { name: "Consultar crédito" }));
    await user.click(await screen.findByRole("button", { name: "Confirmar e consultar" }));
    expect(await screen.findByText("Pronto, aguardando credencial")).toBeInTheDocument();
  });

  it("consulta de menos de 30 dias é reaproveitada e avisa que nada foi cobrado", async () => {
    const user = userEvent.setup();
    mockedApi.post.mockResolvedValue(ok({ check: CHECK, reused: true }));
    renderCard();
    await user.click(screen.getByRole("button", { name: "Consultar crédito" }));
    await user.click(await screen.findByRole("button", { name: "Confirmar e consultar" }));
    expect(await screen.findByText(/nada foi cobrado/u)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Consultar de novo/u }));
    await user.click(await screen.findByRole("button", { name: "Confirmar e consultar" }));
    await waitFor(() => expect(mockedApi.post).toHaveBeenCalledTimes(2));
    expect(mockedApi.post.mock.calls[1]![1]).toMatchObject({ confirmCost: true, force: true });
  });

  it("pessoa anonimizada (LGPD) não mostra situação nem permite consultar", () => {
    renderCard({ anonymized: true });
    expect(screen.getByText(/anonimizado/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Consultar crédito" })).not.toBeInTheDocument();
    expect(mockedApi.get).not.toHaveBeenCalled();
  });

  it("sem CPF/CNPJ o botão fica indisponível e diz o que fazer", () => {
    renderCard({ party: makeParty({ document: undefined }) });
    expect(screen.getByRole("button", { name: "Consultar crédito" })).toBeDisabled();
    expect(screen.getByText(/Cadastre o CPF ou CNPJ/u)).toBeInTheDocument();
  });

  it("sem violações de acessibilidade (axe)", async () => {
    const { container } = renderCard();
    await screen.findByRole("list", { name: "Consultas de crédito anteriores" });
    await expectNoAxeViolations(container);
  });
});

