import { afterEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";

import { extractNfeAccessKey, importReceivedInvoice } from "./received-invoice-import";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn() } }));

const mockedApi = vi.mocked(api);
const KEY = "35190712345678000123550010000012341000012345";

/**
 * F4-L1: a importação de produtos pela chave da NF-e recebida (F2-I2) saiu do serviço fiscal antigo
 * (`services/fiscal.service.ts`, apagado com o payload cru) e mora no Catálogo, que é quem a usa.
 * Mesmas asserções de antes (`fiscal.service.test.ts` "imports received invoice products…" e `ProductsPage.test.tsx`).
 */
describe("importação de produtos pela NF-e recebida (Catálogo)", () => {
  afterEach(() => { vi.clearAllMocks(); });

  it("importa pela chave só pelo backend da empresa, sem nova tentativa", async () => {
    mockedApi.post.mockResolvedValueOnce({ data: { accessKey: KEY, created: 2, updated: 0, products: [], replayed: false } });
    await expect(importReceivedInvoice(KEY)).resolves.toMatchObject({ created: 2 });
    expect(mockedApi.post).toHaveBeenCalledWith("/api/fiscal/imports/received-nfe", { accessKey: KEY }, { retry: false, skipGlobalErrorHandler: true });
  });

  it("lê a chave de 44 números do texto puro e da URL do QR da SEFAZ; recusa o resto", () => {
    expect(extractNfeAccessKey(KEY)).toBe(KEY);
    expect(extractNfeAccessKey(`https://sefaz.example/qrcode?p=${KEY}|2|1|token`)).toBe(KEY);
    expect(extractNfeAccessKey("123456")).toBeUndefined();
  });
});
