import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/http/ApiError";

const { apiGet, notifyUnauthorized } = vi.hoisted(() => ({
  apiGet: vi.fn(),
  notifyUnauthorized: vi.fn(),
}));

vi.mock("@/lib/api", () => ({ api: { get: apiGet } }));
vi.mock("@/lib/http/authBridge", () => ({ notifyUnauthorized }));

import { lookupCnpj, sanitizeCnpj } from "./cnpj.service";

const backendResult = {
  cnpj: "11222333000181",
  legalName: "Mercadinho Bom Preço Ltda",
  tradeName: "Bom Preço",
  status: "ATIVA",
  openedAt: "2015-03-10",
  cnaePrimary: { code: "4712100", description: "Comércio varejista de mercadorias em geral" },
  cnaeSecondary: [{ code: "4721102", description: "Padaria e confeitaria" }],
  legalNature: "Sociedade Empresária Limitada",
  taxRegimeHint: "mei",
  address: {
    street: "Rua das Flores",
    number: "100",
    complement: "Loja 2",
    district: "Centro",
    city: "São Paulo",
    cityIbge: "3550308",
    state: "SP",
    postalCode: "01001000",
  },
  email: "contato@bompreco.test",
  phone: "1133334444",
  branchSuggestion: { branch: "comercio", subtype: "alimentacao_varejo", confidence: "alta", reason: "CNAE 4712-1/00" },
};

function notFound() {
  return new ApiError({
    code: "not_found",
    httpStatus: 404,
    message: "Não encontramos este CNPJ na base pública. Preencha os dados.",
    details: { serverCode: "CNPJ_NOT_FOUND" },
  });
}

describe("cnpj.service (F1-A3: consulta pelo backend)", () => {
  const fetchSpy = vi.fn();

  beforeEach(() => {
    apiGet.mockReset();
    notifyUnauthorized.mockReset();
    fetchSpy.mockReset();
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("chama /api/lookups/cnpj/:cnpj no backend e nunca a BrasilAPI", async () => {
    apiGet.mockResolvedValue({ success: true, data: backendResult });

    await lookupCnpj("11.222.333/0001-81");

    expect(apiGet).toHaveBeenCalledTimes(1);
    const [path, options] = apiGet.mock.calls[0] ?? [];
    expect(path).toBe("/api/lookups/cnpj/11222333000181");
    expect(options).toMatchObject({ retry: false, skipGlobalErrorHandler: true });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("mantém os campos de sempre e traz CNAE em código, regime e ramo sugerido", async () => {
    apiGet.mockResolvedValue({ success: true, data: backendResult });

    await expect(lookupCnpj("11222333000181")).resolves.toEqual({
      cnpj: "11222333000181",
      razaoSocial: "Mercadinho Bom Preço Ltda",
      nomeFantasia: "Bom Preço",
      situacao: "ATIVA",
      abertura: "2015-03-10",
      atividadePrincipal: "Comércio varejista de mercadorias em geral",
      atividadesSecundarias: ["Padaria e confeitaria"],
      naturezaJuridica: "Sociedade Empresária Limitada",
      email: "contato@bompreco.test",
      telefone: "1133334444",
      logradouro: "Rua das Flores",
      numero: "100",
      complemento: "Loja 2",
      bairro: "Centro",
      municipio: "São Paulo",
      codigoMunicipioIbge: "3550308",
      uf: "SP",
      cep: "01001000",
      cnaePrimary: { code: "4712100", description: "Comércio varejista de mercadorias em geral" },
      cnaeSecondary: [{ code: "4721102", description: "Padaria e confeitaria" }],
      legalNature: "Sociedade Empresária Limitada",
      taxRegimeHint: "mei",
      branchSuggestion: backendResult.branchSuggestion,
      provider: "dz23",
    });
  });

  it("aceita CNPJ alfanumérico e envia normalizado", async () => {
    apiGet.mockResolvedValue({ success: true, data: { ...backendResult, cnpj: "12ABC34501DE35" } });

    const result = await lookupCnpj("12.abc.345/01de-35");

    expect(apiGet.mock.calls[0]?.[0]).toBe("/api/lookups/cnpj/12ABC34501DE35");
    expect(result.cnpj).toBe("12ABC34501DE35");
  });

  it("CNPJ inválido não chama o backend", async () => {
    await expect(lookupCnpj("11.222.333/0001-82")).rejects.toThrow(/CNPJ inválido/u);
    await expect(lookupCnpj("")).rejects.toThrow(/CNPJ inválido/u);
    expect(apiGet).not.toHaveBeenCalled();
  });

  it("404 vira a mensagem de preenchimento manual", async () => {
    apiGet.mockRejectedValue(notFound());

    await expect(lookupCnpj("11222333000181")).rejects.toThrow(
      "Não encontramos este CNPJ na base pública. Preencha os dados.",
    );
  });

  it("provedor lento ou fora do ar mostra a mensagem do servidor, que já diz a próxima ação", async () => {
    apiGet.mockRejectedValue(new ApiError({
      code: "server",
      httpStatus: 504,
      message: "A base pública de CNPJ demorou para responder. Tente de novo ou preencha os dados da empresa manualmente.",
      details: { serverCode: "CNPJ_PROVIDER_TIMEOUT" },
    }));

    await expect(lookupCnpj("11222333000181")).rejects.toThrow(/preencha os dados da empresa manualmente/u);
  });

  it("falha de rede sem mensagem do servidor ainda orienta o preenchimento manual", async () => {
    apiGet.mockRejectedValue(new ApiError({ code: "network", message: "Failed to fetch" }));

    await expect(lookupCnpj("11222333000181")).rejects.toThrow(
      "Não foi possível consultar o CNPJ agora. Preencha os dados manualmente.",
    );
  });

  it("sessão vencida avisa a camada de autenticação", async () => {
    apiGet.mockRejectedValue(new ApiError({ code: "unauthorized", httpStatus: 401, message: "Authentication is required." }));

    await expect(lookupCnpj("11222333000181")).rejects.toThrow(/Entre de novo/u);
    expect(notifyUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("sanitizeCnpj tira a máscara, põe em maiúsculas e preserva letras", () => {
    expect(sanitizeCnpj("11.222.333/0001-81")).toBe("11222333000181");
    expect(sanitizeCnpj("12.abc.345/01de-35")).toBe("12ABC34501DE35");
    expect(sanitizeCnpj("123.456.789-09")).toBe("12345678909");
    expect(sanitizeCnpj("")).toBe("");
  });
});
