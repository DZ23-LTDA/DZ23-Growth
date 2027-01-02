import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient, restoreViewport, setViewport } from "@/features/catalog/test-utils";
import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";

import type { PriceTaxGuide } from "../../../backend/shared/src/price-tax";
import { PriceTaxChoice } from "./PriceTaxChoice";

const mocks = vi.hoisted(() => ({ settings: vi.fn(), guide: vi.fn(), save: vi.fn(), toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  getSalesSettings: mocks.settings, getPriceTaxGuide: mocks.guide, updateSalesSettings: mocks.save,
}));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("sonner", () => ({ toast: mocks.toast }));

/* R27-C6. Dados SINTETICOS; os números do exemplo são os das vendas V01 e V02 do plano e chegam do servidor. */
const SETTINGS = {
  maxDiscountBp: 1000, defaultValidityDays: 15, defaultInstallments: 1, defaultIntervalDays: 30, quoteFooter: null,
  nextNumbers: { orcamento: 10, pedido: 1, venda: 42, contrato: 3 }, priceTaxMode: "inclui" as const, commissionTaxBase: "combinado" as const,
};
const GUIDE: PriceTaxGuide = {
  applies: true, onTop: { available: true, reason: null }, unchanged: { openQuotes: 3, contracts: 1, priceLists: 0 },
  example: { priceCents: 100_000, icmsPercent: 18, includedTaxesCents: 7_928, includedNetCents: 92_072, onTopPayableCents: 108_610 },
};
const LOCKED: PriceTaxGuide = { ...GUIDE, onTop: { available: false, reason: "Ainda não está liberada." } };
const sim = () => screen.findByRole("radio", { name: /^Sim, já está no preço/u });
const nao = () => screen.findByRole("radio", { name: /^Não, somar na hora de cobrar/u });

beforeEach(() => {
  mocks.settings.mockReset().mockResolvedValue(SETTINGS);
  mocks.guide.mockReset().mockResolvedValue(GUIDE);
  mocks.save.mockReset();
  Object.values(mocks.toast).forEach((fn) => fn.mockReset());
  setViewport(1280);
});
afterEach(() => restoreViewport());

describe("R27-C6: o preço cadastrado já tem CBS e IBS?", () => {
  it.each([1280, 390])("em %i px mostra preço, imposto e total das duas respostas, sem erro de acessibilidade", async (width) => {
    setViewport(width);
    const { container } = renderWithClient(<PriceTaxChoice />);
    expect(await sim()).toBeChecked();
    const linhas = (nome: string) => within(screen.getByRole("group", { name: nome })).getAllByRole("definition").map((node) => node.textContent?.replace(/\s/gu, " "));
    expect(linhas("Exemplo com o imposto já no preço")).toEqual(["R$ 1.000,00", "R$ 79,28", "R$ 1.000,00", "R$ 920,72"]);
    expect(linhas("Exemplo somando o imposto na cobrança")).toEqual(["R$ 1.000,00", "R$ 86,10", "R$ 1.086,10", "R$ 1.000,00"]);
    expect(screen.getByText(/ICMS de 18%/u)).toBeInTheDocument();
    expect(screen.getByText(/No caixa vale sempre o preço final/u)).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("enquanto não abre, 'Não' fica desativado com o motivo", async () => {
    mocks.guide.mockResolvedValue(LOCKED);
    renderWithClient(<PriceTaxChoice />);
    expect(await nao()).toBeDisabled();
    expect(await nao()).toHaveAccessibleDescription(/Ainda não está liberada\./u);
  });

  it("quem não cobra CBS e IBS por fora só lê que nada muda, sem a pergunta", async () => {
    mocks.guide.mockResolvedValue({ ...LOCKED, applies: false, example: null });
    renderWithClient(<PriceTaxChoice />);
    expect(await screen.findByText("Para a sua empresa nada muda: o cliente paga o preço cadastrado.")).toBeInTheDocument();
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Salvar" })).not.toBeInTheDocument();
  });

  it("sem exemplo do servidor, nenhum número aparece", async () => {
    mocks.guide.mockResolvedValue({ ...LOCKED, example: null });
    renderWithClient(<PriceTaxChoice />);
    await sim();
    expect(document.body.textContent).not.toMatch(/R\$/u);
  });

  it("trocar pede confirmação dizendo o que não muda; cancelar não grava", async () => {
    mocks.save.mockResolvedValue({ ...SETTINGS, priceTaxMode: "sem" });
    const user = userEvent.setup();
    renderWithClient(<PriceTaxChoice />);
    await user.click(await nao());
    await user.click(screen.getByRole("button", { name: "Salvar" }));
    const dialogo = await screen.findByRole("alertdialog");
    expect(dialogo).toHaveTextContent("3 orçamentos e pedidos abertos, 1 contrato e nenhuma tabela de preço com escolha própria");
    await user.click(within(dialogo).getByRole("button", { name: "Cancelar" }));
    expect(mocks.save).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Salvar" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Trocar" }));
    await waitFor(() => expect(mocks.save).toHaveBeenCalledWith({ priceTaxMode: "sem" }));
    expect(mocks.toast.success).toHaveBeenCalled();
  });

  it("a base da comissão grava direto, só com o que mudou", async () => {
    mocks.save.mockResolvedValue({ ...SETTINGS, commissionTaxBase: "sem_cbs_ibs" });
    const user = userEvent.setup();
    renderWithClient(<PriceTaxChoice />);
    await user.click(await screen.findByRole("radio", { name: /^Sobre o valor sem CBS e IBS/u }));
    await user.click(screen.getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(mocks.save).toHaveBeenCalledWith({ commissionTaxBase: "sem_cbs_ibs" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("a recusa do servidor aparece na tela com o motivo", async () => {
    mocks.save.mockRejectedValue(new ApiError({ code: "conflict", httpStatus: 409, message: "Motivo do servidor.", details: { serverCode: "SALES_PRICE_MODE_LOCKED" } }));
    const user = userEvent.setup();
    renderWithClient(<PriceTaxChoice />);
    await user.click(await nao());
    await user.click(screen.getByRole("button", { name: "Salvar" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Trocar" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Motivo do servidor.");
  });
});
