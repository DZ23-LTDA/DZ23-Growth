import { afterEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { AuditApiClient, auditFiltersToQuery } from "@/services/audit.service";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn() } }));

const mockedApi = vi.mocked(api);

const event = {
  id: "e-1",
  occurredAt: "2026-12-01T12:00:00.000000Z",
  actorId: "u-ana",
  actorKind: "user",
  action: "record.update",
  resource: "customers",
  recordId: "c-1",
  summary: "Alterou o cliente",
  changes: { amount: [100, 120] },
  requestId: "r-1",
  ipHash: null,
};

describe("AuditApiClient (F1-D4)", () => {
  afterEach(() => vi.clearAllMocks());

  it("filtros vazios não vão para a query string", () => {
    expect(auditFiltersToQuery({ from: "2026-11-01", to: "", actorId: undefined, resource: "customers" })).toEqual({
      from: "2026-11-01",
      resource: "customers",
    });
  });

  it("lista a trilha com filtros, cursor e limite, só pelo backend", async () => {
    mockedApi.get.mockResolvedValueOnce({ success: true, data: { items: [event], nextCursor: "abc" } });

    const page = await AuditApiClient.list({ from: "2026-11-01", to: "2026-11-30", actorId: "u-ana", resource: "customers" }, "cur-1");

    expect(mockedApi.get).toHaveBeenCalledWith("/api/audit", expect.objectContaining({
      query: { from: "2026-11-01", to: "2026-11-30", actorId: "u-ana", resource: "customers", cursor: "cur-1", limit: 50 },
      retry: false,
      skipGlobalErrorHandler: true,
    }));
    expect(page).toEqual({ items: [event], nextCursor: "abc" });
  });

  it("exportar CSV chama /api/audit/export.csv com os mesmos filtros e devolve o arquivo", async () => {
    const blob = new Blob(["﻿data_hora;usuario"], { type: "text/csv" });
    mockedApi.get.mockResolvedValueOnce(blob);

    const result = await AuditApiClient.exportCsv({ from: "2026-11-01", resource: "customers", actorId: "" });

    expect(mockedApi.get).toHaveBeenCalledWith("/api/audit/export.csv", expect.objectContaining({
      query: { from: "2026-11-01", resource: "customers" },
      responseType: "blob",
      retry: false,
      skipGlobalErrorHandler: true,
    }));
    expect(result).toBe(blob);
  });

  it("histórico de um registro usa a rota do registro (basta poder ver o registro, F1-D3)", async () => {
    mockedApi.get.mockResolvedValueOnce({ success: true, data: { items: [event] } });

    const items = await AuditApiClient.recordHistory("contacts", "c-1");

    expect(mockedApi.get).toHaveBeenCalledWith("/api/audit/records/contacts/c-1", expect.objectContaining({
      retry: false,
      skipGlobalErrorHandler: true,
    }));
    expect(items).toEqual([event]);
  });

  it("histórico de um registro codifica recurso e id no caminho", async () => {
    mockedApi.get.mockResolvedValueOnce({ success: true, data: { items: [] } });

    await AuditApiClient.recordHistory("finance", "a/b?c");

    expect(mockedApi.get).toHaveBeenCalledWith("/api/audit/records/finance/a%2Fb%3Fc", expect.anything());
  });
});
