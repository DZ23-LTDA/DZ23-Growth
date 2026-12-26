import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { expectNoAxeViolations } from "@/test/axe";

import { PausedGenerationCard } from "./PausedGenerationCard";

const client = vi.hoisted(() => ({ getPausedGeneration: vi.fn(), confirmPausedGeneration: vi.fn() }));
vi.mock("@/services/billing/billing-api-client", () => ({ BillingApiClient: client }));
vi.mock("@/config/runtime", async (original) => {
  const actual = await original<typeof import("@/config/runtime")>();
  return { ...actual, runtime: { ...actual.runtime, USE_REST_API: true } };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const contrato = { kind: "contrato", id: "c-1", label: "Contrato nº 7", dueDate: "2027-02-10" };
const recorrencia = { kind: "recorrencia", id: "r-1", label: "Aluguel", dueDate: "2027-02-05" };
const estado = (extra: object) => ({ paused: false, pausedAt: "2027-02-01T00:00:00.000Z", resumedAt: null, items: [contrato, recorrencia], ...extra });

beforeEach(() => {
  client.getPausedGeneration.mockReset();
  client.confirmPausedGeneration.mockReset();
});

describe("geração automática parada", () => {
  it("sem assinatura mostra o que parou, sem oferecer gerar", async () => {
    client.getPausedGeneration.mockResolvedValue(estado({ paused: true }));
    const { container } = renderWithClient(<PausedGenerationCard companyId="empresa-a" licensed={false} />);
    expect(await screen.findByRole("heading", { name: "A geração automática está parada" })).toBeInTheDocument();
    expect(screen.getByText("Contrato nº 7")).toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    await expectNoAxeViolations(container);
  });

  it("Pix Automático retido diz até que dia vale confirmar", async () => {
    const pix = { kind: "pix_automatico", id: "p-1", label: "Pix Automático do contrato nº 7", dueDate: "2027-02-10", confirmBy: "2027-02-07" };
    client.getPausedGeneration.mockResolvedValue(estado({ items: [pix, contrato] }));
    renderWithClient(<PausedGenerationCard companyId="empresa-a" licensed />);
    expect(await screen.findByText(/Confirme até 07\/02\/2027/u)).toBeInTheDocument();
    expect(screen.getAllByText(/Confirme até/u)).toHaveLength(1);
  });

  it("na volta nada vem marcado e só vai o que a pessoa marcou", async () => {
    client.getPausedGeneration.mockResolvedValue(estado({}));
    client.confirmPausedGeneration.mockResolvedValue(estado({ items: [recorrencia] }));
    const user = userEvent.setup();
    renderWithClient(<PausedGenerationCard companyId="empresa-a" licensed />);
    const marca = await screen.findByRole("checkbox", { name: /Contrato nº 7/u });
    expect(marca).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Gerar os marcados (0)" })).toBeDisabled();
    await user.click(marca);
    await user.click(screen.getByRole("button", { name: "Gerar os marcados (1)" }));
    await waitFor(() => expect(client.confirmPausedGeneration).toHaveBeenCalledWith([{ kind: "contrato", id: "c-1" }]));
    await waitFor(() => expect(screen.queryByText("Contrato nº 7")).toBeNull());
    expect(screen.getByText("Aluguel")).toBeInTheDocument();
  });

  it("sem nada parado não aparece; falha de leitura avisa e deixa tentar de novo", async () => {
    client.getPausedGeneration.mockRejectedValueOnce(new Error("fora do ar")).mockResolvedValue(estado({ items: [] }));
    const user = userEvent.setup();
    renderWithClient(<PausedGenerationCard companyId="empresa-a" licensed />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Não foi possível conferir");
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(screen.queryByRole("heading")).toBeNull();
  });
});
