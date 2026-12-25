import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { DOC_TYPE_LABEL, type FinancialDocument, type FinancialDocumentType } from "@/stores/financialDocumentsStore";
import { FinancialDocumentsPage } from "./FinancialDocumentsPage";

/*
 * FECHO-W7: em Documentos Financeiros o rótulo era só um texto acima da caixa. Quem usa leitor de tela ouvia
 * "caixa de texto" sem nome, e clicar no rótulo não levava ao campo. Cada caixa tem de responder pelo rótulo visto.
 */
const COMUNS = [
  "Número", "Data de emissão", "Credor", "Devedor", "CPF/CNPJ do devedor", "Endereço do devedor", "Valor (R$)", "Vencimento", "Cidade", "UF",
  "Testemunha 1", "CPF Testemunha 1", "Testemunha 2", "CPF Testemunha 2", "Observações",
];
const PARCELAS = ["Nº de parcelas", "Valor da parcela", "Juros mensal (%)", "Garantias", "Cláusulas"];
const POR_TIPO: Record<FinancialDocumentType, string[]> = {
  recibo: ["Pagador", "Recebedor", "Forma de pagamento", "Data do pagamento", "Referente a"],
  "nota-promissoria": ["Beneficiário", "Praça de pagamento", "Juros por atraso (% a.m.)", "Multa por atraso (%)"],
  "confissao-divida": PARCELAS,
  "contrato-parcelamento": PARCELAS,
  "termo-quitacao": ["Documento original (ID)", "Valor quitado", "Data da quitação", "Forma de pagamento"],
};
const TIPOS = Object.keys(POR_TIPO) as FinancialDocumentType[];

const estado = vi.hoisted(() => ({ documentos: [] as unknown[] }));

vi.mock("@/features/access/useAccess", () => ({ useAccess: () => ({ can: () => true, access: null, status: "ready" }) }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: () => undefined }));
vi.mock("@/services/hooks/useFinancialDocuments", () => {
  const mutation = { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false };
  return {
    useFinancialDocuments: () => ({ data: estado.documentos }),
    useCreateFinancialDocument: () => mutation,
    useUpdateFinancialDocument: () => mutation,
    useDeleteFinancialDocument: () => mutation,
  };
});

/** Documento SINTETICO do tipo pedido, já gravado (abre por "Editar"). */
function documento(type: FinancialDocumentType): FinancialDocument {
  return { id: `sintetico-${type}`, type, number: "SINTETICO-1", creditor: "Credor SINTETICO", debtor: "Devedor SINTETICO", amount: 10, issueDate: "2026-12-01", createdAt: "2026-12-01T12:00:00.000Z" };
}

function abrir(type: FinancialDocumentType) {
  estado.documentos = [documento(type)];
  render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><FinancialDocumentsPage /></MemoryRouter></QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Editar" }));
  return within(screen.getByRole("dialog", { name: `Editar ${DOC_TYPE_LABEL[type]}` }));
}

describe("FinancialDocumentsPage: rótulo ligado à caixa", () => {
  it.each(TIPOS)("%s: toda caixa do formulário responde pelo rótulo visto na tela", (type) => {
    const dialog = abrir(type);
    const rotulos = [...COMUNS, ...POR_TIPO[type]];
    const caixas = rotulos.map((rotulo) => dialog.getByLabelText(rotulo));
    expect(new Set(caixas).size).toBe(rotulos.length);
    // Nenhuma caixa ficou de fora da lista acima (campo novo sem rótulo cai aqui).
    const naTela = [...screen.getByRole("dialog").querySelectorAll("input, textarea")];
    expect(naTela.filter((caixa) => !caixas.includes(caixa as HTMLElement))).toEqual([]);
  });

  it("digitar pelo rótulo muda o campo certo e o rótulo continua ligado", () => {
    const dialog = abrir("recibo");
    fireEvent.change(dialog.getByLabelText("Pagador"), { target: { value: "Pagador SINTETICO" } });
    expect(dialog.getByLabelText("Pagador")).toHaveValue("Pagador SINTETICO");
    expect(dialog.getByLabelText("Recebedor")).toHaveValue("");
  });

  it("a busca, o filtro de tipo e o seletor de documento novo também têm nome", () => {
    estado.documentos = [];
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><FinancialDocumentsPage /></MemoryRouter></QueryClientProvider>);
    expect(screen.getByRole("textbox", { name: "Buscar documento" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Filtrar por tipo" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Novo documento" })).toBeInTheDocument();
  });
});
