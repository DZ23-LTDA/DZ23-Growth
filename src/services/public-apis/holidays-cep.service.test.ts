import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/http/ApiError";

const { apiGet } = vi.hoisted(() => ({ apiGet: vi.fn() }));

vi.mock("@/lib/api", () => ({ api: { get: apiGet } }));

import { clearPublicApiCache } from "@/lib/publicApiCache";
import { lookupCep } from "./cep.service";
import { listHolidays } from "./holidays.service";

/*
 * F1-FIX6 item 1: feriados e CEP saem do navegador. O navegador chama só o backend
 * (`/api/lookups/holidays/:year` e `/api/lookups/cep/:cep`); nenhuma chamada a provedor externo.
 */
describe("feriados e CEP pelo backend (F1-FIX6)", () => {
  const fetchSpy = vi.fn();

  beforeEach(() => {
    apiGet.mockReset();
    fetchSpy.mockReset();
    clearPublicApiCache();
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("listHolidays chama o backend e nunca a BrasilAPI", async () => {
    apiGet.mockResolvedValue({ success: true, data: [{ date: "2027-04-21", name: "Tiradentes", type: "national" }] });
    await expect(listHolidays(2027)).resolves.toEqual([{ date: "2027-04-21", name: "Tiradentes", type: "national" }]);
    expect(apiGet).toHaveBeenCalledWith("/api/lookups/holidays/2027", expect.objectContaining({ skipGlobalErrorHandler: true }));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("listHolidays guarda o ano em memória: a segunda chamada não vai ao backend", async () => {
    apiGet.mockResolvedValue({ data: [] });
    await listHolidays(2028);
    await listHolidays(2028);
    expect(apiGet).toHaveBeenCalledTimes(1);
  });

  it("listHolidays com falha do backend dá erro amigável (a agenda segue sem feriados)", async () => {
    apiGet.mockRejectedValue(new ApiError({ code: "server", httpStatus: 502, message: "x" }));
    await expect(listHolidays(2029)).rejects.toThrow(/feriados/u);
  });

  it("lookupCep chama o backend e nunca ViaCEP, BrasilAPI ou OpenCEP", async () => {
    apiGet.mockResolvedValue({ data: { cep: "01001000", street: "Praça da Sé", neighborhood: "Sé", city: "São Paulo", state: "SP", ibgeCode: "3550308", provider: "viacep" } });
    await expect(lookupCep("01001-000")).resolves.toEqual({ cep: "01001000", street: "Praça da Sé", neighborhood: "Sé", city: "São Paulo", state: "SP", ibgeCode: "3550308", provider: "viacep" });
    expect(apiGet).toHaveBeenCalledWith("/api/lookups/cep/01001000", expect.objectContaining({ skipGlobalErrorHandler: true }));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("lookupCep: CEP inválido não chama nada; erro do backend traz a próxima ação", async () => {
    await expect(lookupCep("123")).rejects.toThrow("CEP inválido. Informe 8 dígitos.");
    expect(apiGet).not.toHaveBeenCalled();
    apiGet.mockRejectedValue(new ApiError({ code: "not_found", httpStatus: 404, message: "Não encontramos este CEP. Preencha o endereço manualmente.", details: { serverCode: "CEP_NOT_FOUND" } }));
    await expect(lookupCep("99999999")).rejects.toThrow("Não encontramos este CEP. Preencha o endereço manualmente.");
    apiGet.mockRejectedValue(new Error("rede"));
    await expect(lookupCep("88888888")).rejects.toThrow(/manualmente/u);
  });
});
