import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { fakeAccess } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";

import { catalogKeys } from "./keys";
import { ReceivedInvoiceImportButton } from "./ReceivedInvoiceImport";
import { renderWithClient } from "./test-utils";

/**
 * F2-I2 — o botão "Importar nota fiscal" volta ao Catálogo: a importação da NF-e recebida agora
 * grava no catálogo novo (`/api/fiscal/imports/received-nfe`), e a lista do catálogo é atualizada.
 */
const KEY = "35190712345678000123550010000012341000012345";
const mocks = vi.hoisted(() => ({
  importInvoice: vi.fn(),
  access: { current: null as null | ReturnType<typeof import("@/test/access").fakeAccess> },
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("@/services/fiscal.service", async (original) => ({
  ...(await original<typeof import("@/services/fiscal.service")>()),
  fiscalService: { importReceivedInvoice: mocks.importInvoice },
}));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => mocks.access.current }));
vi.mock("sonner", () => ({ toast: mocks.toast }));

beforeEach(() => {
  mocks.importInvoice.mockReset();
  mocks.toast.success.mockReset();
  mocks.toast.error.mockReset();
  mocks.access.current = fakeAccess();
});

describe("ReceivedInvoiceImportButton (F2-I2)", () => {
  it("importa pela chave de 44 números, avisa o resultado e atualiza o catálogo da empresa", async () => {
    mocks.importInvoice.mockResolvedValue({ accessKey: KEY, created: 2, updated: 1, products: [], replayed: false });
    const user = userEvent.setup();
    const { client } = renderWithClient(<ReceivedInvoiceImportButton />);
    const invalidate = vi.spyOn(client, "invalidateQueries");

    await user.click(screen.getByRole("button", { name: "Importar nota fiscal" }));
    const dialog = await screen.findByRole("dialog", { name: "Adicionar produtos pela nota fiscal" });
    await expectNoAxeViolations(dialog);
    const importButton = screen.getByRole("button", { name: "Consultar e importar" });
    expect(importButton).toBeDisabled();

    await user.type(screen.getByLabelText("Chave de acesso da NF-e"), `https://sefaz.example/qrcode?p=${KEY}|2|1`);
    await user.click(importButton);

    await waitFor(() => expect(mocks.importInvoice).toHaveBeenCalledWith(KEY));
    expect(mocks.toast.success).toHaveBeenCalledWith("Produtos da nota importados para o catálogo.", { description: "2 criado(s) e 1 atualizado(s)." });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: catalogKeys.all("empresa-a") });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("nota já importada avisa sem erro; falha mostra a mensagem do servidor e mantém o diálogo", async () => {
    mocks.importInvoice.mockResolvedValueOnce({ accessKey: KEY, created: 1, updated: 0, products: [], replayed: true });
    mocks.importInvoice.mockRejectedValueOnce(new Error("Conecte a Focus NFe para importar notas recebidas."));
    const user = userEvent.setup();
    renderWithClient(<ReceivedInvoiceImportButton />);

    await user.click(screen.getByRole("button", { name: "Importar nota fiscal" }));
    await user.type(await screen.findByLabelText("Chave de acesso da NF-e"), KEY);
    await user.click(screen.getByRole("button", { name: "Consultar e importar" }));
    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledWith("Esta nota já tinha sido importada.", expect.anything()));

    await user.click(screen.getByRole("button", { name: "Importar nota fiscal" }));
    await user.type(await screen.findByLabelText("Chave de acesso da NF-e"), KEY);
    await user.click(screen.getByRole("button", { name: "Consultar e importar" }));
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith("Conecte a Focus NFe para importar notas recebidas."));
    expect(screen.getByRole("dialog", { name: "Adicionar produtos pela nota fiscal" })).toBeInTheDocument();
  });

  it("só aparece para quem pode importar nota fiscal E cadastrar produto", () => {
    mocks.access.current = fakeAccess({ denyActions: [["fiscal", "create"]] });
    const { unmount } = renderWithClient(<ReceivedInvoiceImportButton />);
    expect(screen.queryByRole("button", { name: "Importar nota fiscal" })).not.toBeInTheDocument();
    unmount();

    mocks.access.current = fakeAccess({ denyActions: [["products", "create"]] });
    renderWithClient(<ReceivedInvoiceImportButton />);
    expect(screen.queryByRole("button", { name: "Importar nota fiscal" })).not.toBeInTheDocument();
  });
});
