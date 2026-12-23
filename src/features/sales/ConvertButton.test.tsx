import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { apiError, apiMock, routeApi } from "@/test/parties";

import { ConvertButton } from "./ConvertButton";
import { callsTo, holdConvert, newServer, salesRoutes, type FakeSalesServer } from "./g5-fake-server";
import { makeDoc, renderSalesPage } from "./g5-test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const mockedApi = apiMock(api);
let server: FakeSalesServer;

beforeEach(() => {
  vi.clearAllMocks();
  server = newServer({ docs: [makeDoc(), makeDoc({ id: "pedido-1", kind: "pedido", number: 3, status: "aberto" })] });
  routeApi(mockedApi, salesRoutes(server));
});

describe("ConvertButton (F2-G5)", () => {
  it("clique duplo: uma chamada só; o botão fica desabilitado e anuncia o andamento", async () => {
    holdConvert(server);
    const onDone = vi.fn();
    const user = userEvent.setup();
    renderSalesPage(<ConvertButton document={makeDoc()} to="venda" onDone={onDone} onProblem={vi.fn()} />);
    const button = screen.getByRole("button", { name: "Converter em venda" });
    await user.dblClick(button);
    await user.click(button);
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
    await act(async () => server.hold.release());
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(callsTo(server, "POST", /\/convert$/u)).toHaveLength(1);
    expect(onDone.mock.calls[0]![0]).toMatchObject({ kind: "venda", sourceDocumentId: "doc-orc-1" });
  });

  it("'Gerar pedido' converte para pedido", async () => {
    const onDone = vi.fn();
    const user = userEvent.setup();
    renderSalesPage(<ConvertButton document={makeDoc()} to="pedido" onDone={onDone} onProblem={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: "Gerar pedido" }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(callsTo(server, "POST", /\/convert$/u)[0]?.body).toMatchObject({ to: "pedido", version: "v1" });
  });

  it("'Faturar pedido' chama /invoice", async () => {
    const onDone = vi.fn();
    const user = userEvent.setup();
    renderSalesPage(<ConvertButton document={makeDoc({ id: "pedido-1", kind: "pedido", number: 3, status: "aberto" })} to="faturar" onDone={onDone} onProblem={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: "Faturar pedido" }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(callsTo(server, "POST", /\/pedido-1\/invoice$/u)).toHaveLength(1);
  });

  it("recusa do servidor vai para onProblem com o código e libera o botão de novo", async () => {
    server.overrides.set("POST /api/sales/documents/doc-orc-1/convert", () => {
      throw apiError(403, "SALES_DISCOUNT_APPROVAL_REQUIRED", "Desconto acima do permitido.", { maxDiscountBp: 1000 });
    });
    const onProblem = vi.fn();
    const user = userEvent.setup();
    renderSalesPage(<ConvertButton document={makeDoc()} to="venda" onDone={vi.fn()} onProblem={onProblem} />);
    await user.click(screen.getByRole("button", { name: "Converter em venda" }));
    await waitFor(() => expect(onProblem).toHaveBeenCalled());
    expect(onProblem.mock.calls[0]![0]).toMatchObject({ serverCode: "SALES_DISCOUNT_APPROVAL_REQUIRED", maxDiscountBp: 1000 });
    expect(screen.getByRole("button", { name: "Converter em venda" })).toBeEnabled();
  });
});
