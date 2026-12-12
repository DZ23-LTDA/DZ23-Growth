import { describe, expect, it } from "vitest";

import { makeIssued } from "@/features/fiscal/issue/issue-test-support";

import { newServer, salesRoutes } from "./g5-fake-server";

type Listing = { data: { documents: Array<{ id: string }>; live: Array<{ id: string }> } };

/**
 * R6 (F4): o servidor real devolve só as notas da operação do caminho (venda, ciclo do contrato ou PDV), e `live` só com as
 * notas vivas. O dublê dos testes de Vendas precisa fazer o mesmo; senão a tela "passa" no teste com a nota de outra origem.
 */
describe("g5-fake-server — notas por origem como o servidor real", () => {
  const server = newServer();
  server.fiscalDocuments = [
    makeIssued({ id: "nota-venda-1", origin: { kind: "venda", id: "venda-1" } }),
    makeIssued({ id: "nota-venda-2", origin: { kind: "venda", id: "venda-2" } }),
    makeIssued({ id: "nota-ciclo", type: "nfse", origin: { kind: "contrato_ciclo", id: "contrato-1:ciclo-3" } }),
    makeIssued({ id: "nota-pdv", type: "nfce", origin: { kind: "pdv", id: "pdv-9" } }),
    makeIssued({ id: "nota-venda-1-rejeitada", status: "rejeitada", origin: { kind: "venda", id: "venda-1" } }),
  ];
  const get = (path: string) => salesRoutes(server).get!(path) as Listing;

  it("venda: só as notas daquela venda; as rejeitadas ficam em documents e fora de live", () => {
    const { data } = get("/api/sales/venda-1/fiscal-documents");
    expect(data.documents.map((item) => item.id)).toEqual(["nota-venda-1", "nota-venda-1-rejeitada"]);
    expect(data.live.map((item) => item.id)).toEqual(["nota-venda-1"]);
  });

  it("ciclo do contrato e PDV usam a origem do próprio caminho", () => {
    expect(get("/api/recurring-contracts/contrato-1/cycles/ciclo-3/fiscal-documents").data.documents.map((item) => item.id)).toEqual(["nota-ciclo"]);
    expect(get("/api/recurring-contracts/contrato-1/cycles/ciclo-4/fiscal-documents").data.documents).toEqual([]);
    expect(get("/api/pos/sales/pdv-9/fiscal-documents").data.documents.map((item) => item.id)).toEqual(["nota-pdv"]);
  });

  it("origem sem nota devolve vazio (nada vaza de outra operação)", () => {
    expect(get("/api/sales/venda-3/fiscal-documents").data).toEqual({ documents: [], live: [] });
  });
});
