import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";
import { fakeAccess, type FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";

import { extractPdfText } from "./extract-pdf-text";
import type { SalesDocument } from "../../../backend/shared/src/sales";

const mocks = vi.hoisted(() => ({ get: vi.fn(), access: { current: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => fakeAccess(mocks.access.current) }));
vi.mock("@/lib/api", () => ({ api: { get: mocks.get } }));
vi.mock("@/hooks/useTenant", () => ({
  useTenant: () => ({ tenant: { company: { id: "empresa-a", name: "Empresa A Fantasia", branding: { brandName: "Empresa A", accent: "#000" } } } }),
}));

import { QuotePdfButton } from "./QuotePdfButton";

const doc: SalesDocument = {
  id: "doc-1",
  kind: "orcamento",
  number: 55,
  status: "enviado",
  partyId: "p-1",
  issueDate: "2026-12-02",
  validUntil: "2026-12-20",
  items: [{
    id: "l-1", itemId: "i-1", description: "Consultoria", quantity: "3", unitPriceCents: 10_000,
    discountCents: 500, costCents: 4_321, lineTotalCents: 29_500, allocatedDiscountCents: 0,
  }],
  discount: { type: "valor", value: 0 },
  freightCents: 0,
  otherCostsCents: 0,
  totals: { itemsCents: 29_500, discountCents: 0, freightCents: 0, otherCostsCents: 0, totalCents: 29_500 },
  installments: [{ number: 1, dueDate: "2026-12-20", amountCents: 29_500, method: "pix" }],
  notes: "Para o cliente",
  internalNotes: "OBSERVACAO INTERNA",
  origin: "manual",
  ownerId: "u-1",
  isDemo: false,
  createdAt: "2026-12-02T10:00:00.000Z",
  updatedAt: "2026-12-02T10:00:00.000Z",
  version: "v1",
};

const forbidden = () => new ApiError({ code: "forbidden", message: "Sem permissão", httpStatus: 403 });

let blobs: Blob[] = [];
let anchorClick: ReturnType<typeof vi.spyOn>;
let downloads: string[] = [];

beforeEach(() => {
  mocks.get.mockReset();
  mocks.access.current = {};
  blobs = [];
  downloads = [];
  vi.stubGlobal("URL", Object.assign(URL, {
    createObjectURL: vi.fn((blob: Blob) => { blobs.push(blob); return "blob:pdf"; }),
    revokeObjectURL: vi.fn(),
  }));
  anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    downloads.push(this.download);
  });
});
afterEach(() => {
  anchorClick.mockRestore();
  vi.unstubAllGlobals();
});

function routeGets(routes: Record<string, () => unknown>) {
  mocks.get.mockImplementation(async (path: string) => {
    const handler = routes[path];
    if (!handler) throw new Error(`rota inesperada ${path}`);
    return handler();
  });
}

async function pdfText(): Promise<string> {
  const blob = blobs[0]!;
  // O Blob do jsdom não tem arrayBuffer(); o FileReader dele lê.
  const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
  return extractPdfText(new Uint8Array(buffer));
}

describe("Botão PDF do orçamento (F2-G9)", () => {
  it("busca o orçamento, o cliente, a empresa e o rodapé e baixa o PDF com cabeçalho, itens e total", async () => {
    routeGets({
      "/api/sales/documents/doc-1": () => ({ success: true, data: { ...doc, receivables: [] } }),
      "/api/parties/p-1": () => ({ data: { id: "p-1", name: "Cliente Um Ltda" } }),
      "/api/companies/empresa-a/settings": () => ({ data: { tenantId: "t", companyId: "empresa-a", tradeName: "Empresa A Fantasia", legalName: "Empresa A Ltda", cnpj: "11.222.333/0001-81", city: "Campinas", state: "SP" } }),
      "/api/sales/rules": () => ({ data: { rules: { quoteFooter: "Rodapé das configurações" } } }),
    });
    const user = userEvent.setup();
    const { container } = render(<QuotePdfButton documentId="doc-1" />);
    await expectNoAxeViolations(container);
    await user.click(screen.getByRole("button", { name: "Baixar PDF do orçamento" }));
    await waitFor(() => expect(downloads).toEqual(["orcamento-55-empresa-a-fantasia.pdf"]));
    expect(blobs[0]!.type).toBe("application/pdf");
    const text = await pdfText();
    expect(text).toContain("Empresa A Fantasia");
    expect(text).toContain("CNPJ 11.222.333/0001-81");
    expect(text).toContain("Orçamento nº 55");
    expect(text).toContain("Cliente Um Ltda");
    expect(text).toContain("Consultoria");
    expect(text).toContain("R$ 295,00");
    expect(text).toContain("Rodapé das configurações");
    expect(text).not.toContain("OBSERVACAO INTERNA");
    expect(screen.getByRole("status")).toHaveTextContent("PDF do orçamento nº 55 baixado.");
  });

  it("sem permissão para ler empresa, cliente ou configurações, usa o nome da empresa da sessão e segue", async () => {
    routeGets({
      "/api/sales/documents/doc-1": () => ({ data: doc }),
      "/api/parties/p-1": () => { throw forbidden(); },
      "/api/companies/empresa-a/settings": () => { throw forbidden(); },
      "/api/sales/rules": () => { throw forbidden(); },
    });
    const user = userEvent.setup();
    render(<QuotePdfButton documentId="doc-1" />);
    await user.click(screen.getByRole("button", { name: "Baixar PDF do orçamento" }));
    await waitFor(() => expect(downloads).toHaveLength(1));
    const text = await pdfText();
    expect(text).toContain("Empresa A Fantasia");
    expect(text).toContain("Cliente: Cliente");
  });

  it("R-F6-73: o vendedor (sem Configurações) tem o rodapé pela leitura das regras e nada pede as configurações completas", async () => {
    mocks.access.current = { deny: ["settings"] };
    routeGets({
      "/api/sales/documents/doc-1": () => ({ data: doc }),
      "/api/parties/p-1": () => ({ data: { name: "Cliente Um Ltda" } }),
      "/api/companies/empresa-a/settings": () => ({ data: {} }),
      "/api/sales/rules": () => ({ data: { rules: { maxDiscountBp: 1000, defaultValidityDays: 15, quoteFooter: "Rodapé SINTETICO" } } }),
    });
    const user = userEvent.setup();
    render(<QuotePdfButton documentId="doc-1" />);
    await user.click(screen.getByRole("button", { name: "Baixar PDF do orçamento" }));
    await waitFor(() => expect(downloads).toHaveLength(1));
    expect(await pdfText()).toContain("Rodapé SINTETICO");
    expect(mocks.get.mock.calls.map(([path]) => path)).not.toContain("/api/sales/settings");
  });

  it("quem não vê clientes nem fornecedores: o nome não é pedido, a tela avisa e o PDF sai", async () => {
    mocks.access.current = { deny: ["customers", "suppliers"] };
    routeGets({
      "/api/sales/documents/doc-1": () => ({ data: doc }),
      "/api/companies/empresa-a/settings": () => ({ data: {} }),
      "/api/sales/rules": () => ({ data: { rules: {} } }),
    });
    const user = userEvent.setup();
    render(<QuotePdfButton documentId="doc-1" />);
    expect(screen.getByText(/o PDF sai sem o nome do cliente/u)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Baixar PDF do orçamento" }));
    await waitFor(() => expect(downloads).toHaveLength(1));
    expect(mocks.get.mock.calls.map(([path]) => path)).not.toContain("/api/parties/p-1");
  });

  it("orçamento que não existe ou não é visível mostra o erro e não baixa nada", async () => {
    routeGets({
      "/api/sales/documents/doc-1": () => { throw new ApiError({ code: "not_found", message: "Documento não encontrado.", httpStatus: 404 }); },
    });
    const user = userEvent.setup();
    render(<QuotePdfButton documentId="doc-1" />);
    await user.click(screen.getByRole("button", { name: "Baixar PDF do orçamento" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Não foi possível gerar o PDF: Documento não encontrado.");
    expect(downloads).toHaveLength(0);
  });

  it("clique duplo gera um PDF só e o botão fica ocupado enquanto gera", async () => {
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    routeGets({
      "/api/sales/documents/doc-1": async () => { await gate; return { data: doc }; },
      "/api/parties/p-1": () => ({ data: { name: "Cliente" } }),
      "/api/companies/empresa-a/settings": () => ({ data: {} }),
      "/api/sales/rules": () => ({ data: { rules: {} } }),
    });
    const user = userEvent.setup();
    render(<QuotePdfButton documentId="doc-1" />);
    const button = screen.getByRole("button", { name: "Baixar PDF do orçamento" });
    await user.click(button);
    await user.click(button);
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
    await act(async () => { release(); });
    await waitFor(() => expect(downloads).toHaveLength(1));
    expect(mocks.get.mock.calls.filter(([path]) => path === "/api/sales/documents/doc-1")).toHaveLength(1);
  });
});
