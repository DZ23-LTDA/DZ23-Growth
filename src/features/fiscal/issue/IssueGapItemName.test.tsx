import { screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderSales } from "@/features/sales/test-utils";
import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { apiMock, routeApi, setViewport } from "@/test/parties";

import { IssuePreviewDialog } from "./IssuePreviewDialog";
import { SALE_ID, gapsError, issueRoutes, newIssueServer, type FakeIssueServer } from "./issue-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() } }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});

/* FIX-O15 (2b): a mesma troca do id do item pelo nome na prévia de emissão comum (NF-e/NFS-e). */
const mockedApi = apiMock(api);
let server: FakeIssueServer;
const ITEM_ID = "09949d3a-1b2c-4d3e-8f40-5a6b7c8d9e0f";
const MESSAGE = `Item ${ITEM_ID}: informe o CST e a cClassTrib do IBS/CBS (tabela oficial) no cadastro do produto ou na regra de operação.`;

beforeEach(() => {
  vi.clearAllMocks();
  accessState.options = {};
  setViewport(1280);
  server = newIssueServer();
  routeApi(mockedApi, issueRoutes(server));
  server.overrides.set(`POST /api/sales/${SALE_ID}/fiscal-documents/preview`, () => {
    throw gapsError([{ code: "REFORM_CLASSIFICATION_REQUIRED", itemId: ITEM_ID, message: MESSAGE }], "TAX_CALCULATION_GAPS");
  });
});

describe("IssuePreviewDialog — lacuna sem o id do item (FIX-O15 2b)", () => {
  it("usa o nome do item que a operação já conhece", async () => {
    renderSales(<IssuePreviewDialog open onOpenChange={vi.fn()} origin={{ kind: "venda", saleId: SALE_ID }} type="nfe" itemLabels={{ [ITEM_ID]: "Arroz 5 kg" }} />);
    const list = await screen.findByRole("list", { name: "O que falta para emitir" });
    expect(within(list).getByText(/Arroz 5 kg: informe o CST e a cClassTrib/u)).toBeInTheDocument();
    expect(list.textContent).not.toContain(ITEM_ID);
  });

  it("sem o nome, diz 'Item da nota'", async () => {
    renderSales(<IssuePreviewDialog open onOpenChange={vi.fn()} origin={{ kind: "venda", saleId: SALE_ID }} type="nfe" />);
    const list = await screen.findByRole("list", { name: "O que falta para emitir" });
    expect(within(list).getByText(/Item da nota: informe o CST e a cClassTrib/u)).toBeInTheDocument();
    expect(list.textContent).not.toContain(ITEM_ID);
  });
});
