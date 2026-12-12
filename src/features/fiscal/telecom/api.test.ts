import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";

import { listGasUnits } from "../gas/api";
import { listNfcomProfiles, listNfcomSubscribers } from "./api";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn() } }));
const get = vi.mocked(api.get);

/** Servidor paginado (limit até 100, offset): devolve a página pedida de `total` registros SINTETICOS. */
function pagedServer(total: number) {
  get.mockImplementation(async (_path: string, options?: { query?: Record<string, unknown> }) => {
    const limit = Number(options?.query?.limit ?? 100);
    const offset = Number(options?.query?.offset ?? 0);
    const items = Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, index) => ({ id: `registro-${offset + index}` }));
    return { success: true, data: { items, total } };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("FIX-O9 (16): cadastros da NFCom e da NFGás leem TODAS as páginas do servidor", () => {
  it.each([
    ["perfis da NFCom", listNfcomProfiles, "/api/fiscal/v2/telecom/product-profiles"],
    ["assinantes da NFCom", listNfcomSubscribers, "/api/fiscal/v2/telecom/subscribers"],
    ["unidades de gás", listGasUnits, "/api/fiscal/v2/gas/units"],
  ] as const)("%s: o 101º em diante também chega (não parece \"não configurado\")", async (_name, list, path) => {
    pagedServer(250);
    const items = await list();
    expect(items).toHaveLength(250);
    expect(items.at(-1)).toMatchObject({ id: "registro-249" });
    const offsets = get.mock.calls.filter((call) => call[0] === path).map((call) => (call[1] as { query: { offset: number } }).query.offset);
    expect(offsets).toEqual([0, 100, 200]);
  });

  it("para quando o servidor devolve página vazia (total incoerente não vira laço sem fim)", async () => {
    get.mockResolvedValue({ success: true, data: { items: [], total: 999 } });
    expect(await listNfcomSubscribers()).toEqual([]);
    expect(get).toHaveBeenCalledTimes(1);
  });
});
