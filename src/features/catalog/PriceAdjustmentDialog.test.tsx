import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";
import { preencher } from "@/test/preencher";

import { PriceAdjustmentDialog } from "./PriceAdjustmentDialog";
import { renderWithClient } from "./test-utils";

const mocks = vi.hoisted(() => ({ preview: vi.fn(), apply: vi.fn(), toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  previewPriceAdjustment: mocks.preview,
  applyPriceAdjustment: mocks.apply,
}));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("sonner", () => ({ toast: mocks.toast }));

const PREVIEW = {
  previewToken: "token-1",
  rows: [
    { id: "a", name: "Camiseta", beforeCents: 990, afterCents: 1090 },
    { id: "b", name: "Boné", beforeCents: 2000, afterCents: 2190 },
  ],
  count: 2,
  expiresAt: "2026-12-02T12:10:00.000Z",
};

function renderDialog(onOpenChange = vi.fn()) {
  return renderWithClient(
    <PriceAdjustmentDialog open onOpenChange={onOpenChange} categories={[{ id: "c1", name: "Roupas" }]} />,
  );
}

beforeEach(() => {
  mocks.preview.mockReset();
  mocks.apply.mockReset();
  mocks.toast.success.mockReset();
  mocks.toast.error.mockReset();
});

describe("PriceAdjustmentDialog (F2-G2)", () => {
  it("só habilita Aplicar depois da prévia, que lista antes e depois", async () => {
    mocks.preview.mockResolvedValue(PREVIEW);
    mocks.apply.mockResolvedValue({ updated: 2 });
    const onOpenChange = vi.fn();
    const user = userEvent.setup();
    renderDialog(onOpenChange);
    const dialog = screen.getByRole("dialog", { name: "Reajustar preços" });

    const aplicar = within(dialog).getByRole("button", { name: /Aplicar reajuste/u });
    expect(aplicar).toBeDisabled();

    await user.selectOptions(within(dialog).getByLabelText("Quais itens"), "categoria:c1");
    await preencher(user, within(dialog).getByLabelText("Percentual"), "10");
    await user.selectOptions(within(dialog).getByLabelText("Arredondamento"), "final_90");
    await user.click(within(dialog).getByRole("button", { name: "Ver prévia" }));

    expect(mocks.preview).toHaveBeenCalledWith({ filter: { categoryId: "c1" }, mode: "percentual", value: 1000, rounding: "final_90" });
    const tabela = await within(dialog).findByRole("table", { name: "Prévia do reajuste" });
    expect(within(tabela).getByText("Camiseta")).toBeInTheDocument();
    expect(within(tabela).getByText("R$ 9,90")).toBeInTheDocument();
    expect(within(tabela).getByText("R$ 10,90")).toBeInTheDocument();
    expect(within(dialog).getByText(/2 itens vão mudar de preço/u)).toBeInTheDocument();
    await expectNoAxeViolations(dialog);

    await user.click(within(dialog).getByRole("button", { name: "Aplicar reajuste em 2 itens" }));
    expect(mocks.apply).toHaveBeenCalledWith("token-1", expect.stringMatching(/^reajuste_/u));
    expect(mocks.toast.success).toHaveBeenCalledWith("2 preços atualizados.", expect.anything());
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("mudar a regra depois da prévia desabilita Aplicar até gerar outra", async () => {
    mocks.preview.mockResolvedValue(PREVIEW);
    const user = userEvent.setup();
    renderDialog();
    const dialog = screen.getByRole("dialog", { name: "Reajustar preços" });
    await preencher(user, within(dialog).getByLabelText("Percentual"), "10");
    await user.click(within(dialog).getByRole("button", { name: "Ver prévia" }));
    await within(dialog).findByRole("table", { name: "Prévia do reajuste" });
    await preencher(user, within(dialog).getByLabelText("Percentual"), "12");
    expect(within(dialog).queryByRole("table", { name: "Prévia do reajuste" })).not.toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: /Aplicar reajuste/u })).toBeDisabled();
  });

  it("409 'Os preços mudaram' pede nova prévia e não fecha", async () => {
    mocks.preview.mockResolvedValue(PREVIEW);
    mocks.apply.mockRejectedValue(new ApiError({
      code: "conflict", httpStatus: 409, message: "Os preços mudaram. Gere a prévia de novo.",
      details: { serverCode: "PRICE_ADJUSTMENT_STALE" },
    }));
    const onOpenChange = vi.fn();
    const user = userEvent.setup();
    renderDialog(onOpenChange);
    const dialog = screen.getByRole("dialog", { name: "Reajustar preços" });
    await preencher(user, within(dialog).getByLabelText("Percentual"), "10");
    await user.click(within(dialog).getByRole("button", { name: "Ver prévia" }));
    await user.click(await within(dialog).findByRole("button", { name: "Aplicar reajuste em 2 itens" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Os preços mudaram. Gere a prévia de novo.");
    expect(within(dialog).getByRole("button", { name: /Aplicar reajuste/u })).toBeDisabled();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it("valor inválido não chama a prévia", async () => {
    const user = userEvent.setup();
    renderDialog();
    const dialog = screen.getByRole("dialog", { name: "Reajustar preços" });
    await user.selectOptions(within(dialog).getByLabelText("Como reajustar"), "definir");
    await preencher(user, within(dialog).getByLabelText("Novo preço"), "0");
    await user.click(within(dialog).getByRole("button", { name: "Ver prévia" }));
    expect(mocks.preview).not.toHaveBeenCalled();
    expect(within(dialog).getByText(/maior que zero/u)).toBeInTheDocument();
  });
});
