import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { RestPlatformAdminRepository } from "./PlatformAdminRepository";
import {
  PLATFORM_AGGREGATE_ORIGENS,
  parsePlatformAggregate,
  platformAggregateErrorCode,
} from "./platform-aggregate";

import type { PlatformAggregate } from "./platform-aggregate";

vi.mock("@/lib/api", () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
  },
}));

function validPayload(): PlatformAggregate {
  return {
    produtos: [
      {
        origem: "core",
        label: "Core",
        availability: "available",
        total: 2,
        lojas: [
          {
            origem: "core",
            id: "tenant-1",
            tenantId: "tenant-1",
            nome: "Organização Alfa",
            vertical: "core",
            status: "active",
            contato: null,
            contagens: { servicos: 0, profissionais: 0 },
          },
          {
            origem: "core",
            id: "tenant-2",
            tenantId: "tenant-2",
            nome: "Organização Beta",
            vertical: "core",
            status: "trial",
            contato: "(**) *****-**21",
            contagens: { servicos: 0, profissionais: 0 },
          },
        ],
      },
    ],
    meta: { geradoEm: "2026-11-09T00:00:00.000Z", fonte: "server", filtros: ["filtro declarado"] },
  };
}

describe("parsePlatformAggregate", () => {
  it("aceita o contrato do Core", () => {
    const parsed = parsePlatformAggregate(validPayload());

    expect(parsed.produtos.map((produto) => produto.origem)).toEqual(["core"]);
    expect([...PLATFORM_AGGREGATE_ORIGENS]).toEqual(["core"]);
    expect(parsed.produtos.flatMap((produto) => produto.lojas).every(
      (loja) => PLATFORM_AGGREGATE_ORIGENS.includes(loja.origem),
    )).toBe(true);
    expect(parsed.meta.fonte).toBe("server");
  });

  it("rejeita loja sem origem", () => {
    const payload = validPayload();
    const loja = { ...payload.produtos[0]!.lojas[0]! } as Record<string, unknown>;
    delete loja.origem;

    expect(() => parsePlatformAggregate({
      ...payload,
      produtos: [{ ...payload.produtos[0]!, total: 1, lojas: [loja] }],
    })).toThrow("PLATFORM_AGGREGATE_INVALID_RESPONSE");
  });

  it("rejeita loja com origem diferente do produto que a contém", () => {
    const payload = validPayload();

    expect(() => parsePlatformAggregate({
      ...payload,
      produtos: [{ ...payload.produtos[0]!, total: 1, lojas: [{ ...payload.produtos[0]!.lojas[0]!, origem: "outro" }] }],
    })).toThrow("PLATFORM_AGGREGATE_INVALID_RESPONSE");
  });

  it("rejeita origem desconhecida", () => {
    const payload = validPayload();

    expect(() => parsePlatformAggregate({
      ...payload,
      produtos: [{ ...payload.produtos[0]!, origem: "outro-produto" }],
    })).toThrow("PLATFORM_AGGREGATE_INVALID_RESPONSE");
  });

  it("rejeita total que não confere com as lojas", () => {
    const payload = validPayload();

    expect(() => parsePlatformAggregate({
      ...payload,
      produtos: [{ ...payload.produtos[0]!, total: 9 }],
    })).toThrow("PLATFORM_AGGREGATE_INVALID_RESPONSE");
  });

  it("rejeita resposta que não é objeto e lista de produtos ausente", () => {
    expect(() => parsePlatformAggregate(null)).toThrow("PLATFORM_AGGREGATE_INVALID_RESPONSE");
    expect(() => parsePlatformAggregate({})).toThrow("PLATFORM_AGGREGATE_INVALID_RESPONSE");
  });

  it("rejeita contagem negativa ou não numérica", () => {
    const payload = validPayload();
    const loja = { ...payload.produtos[0]!.lojas[0]!, contagens: { servicos: -1, profissionais: 2 } };

    expect(() => parsePlatformAggregate({
      ...payload,
      produtos: [{ ...payload.produtos[0]!, total: 1, lojas: [loja] }],
    })).toThrow("PLATFORM_AGGREGATE_INVALID_RESPONSE");
  });
});

describe("platformAggregateErrorCode", () => {
  it("lê o código do servidor em details.serverCode", () => {
    expect(platformAggregateErrorCode({
      code: "server",
      details: { serverCode: "PLATFORM_AGGREGATE_SOURCE_UNAVAILABLE" },
    })).toBe("PLATFORM_AGGREGATE_SOURCE_UNAVAILABLE");
  });

  it("cai para o código local do erro", () => {
    expect(platformAggregateErrorCode({ code: "forbidden" })).toBe("forbidden");
  });

  it("devolve undefined quando não há código", () => {
    expect(platformAggregateErrorCode(new Error("boom"))).toBeUndefined();
    expect(platformAggregateErrorCode(null)).toBeUndefined();
    expect(platformAggregateErrorCode("texto")).toBeUndefined();
  });
});

describe("RestPlatformAdminRepository.getAggregate", () => {
  beforeEach(() => {
    vi.mocked(api.get).mockReset();
  });

  it("chama GET /api/platform/aggregate e valida a resposta", async () => {
    const payload = validPayload();
    vi.mocked(api.get).mockResolvedValueOnce({ data: payload });

    const aggregate = await new RestPlatformAdminRepository().getAggregate();

    expect(api.get).toHaveBeenCalledWith("/api/platform/aggregate", { skipGlobalErrorHandler: true });
    expect(aggregate.produtos.map((produto) => produto.origem)).toEqual([...PLATFORM_AGGREGATE_ORIGENS]);
  });

  it("falha fechado quando a API devolve payload fora do contrato", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ data: { produtos: [{ origem: "core", lojas: [{}], total: 1 }] } });

    await expect(new RestPlatformAdminRepository().getAggregate()).rejects.toThrow(
      "PLATFORM_AGGREGATE_INVALID_RESPONSE",
    );
  });

  it("propaga erro do servidor sem inventar dados", async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new Error("PLATFORM_AGGREGATE_SOURCE_UNAVAILABLE"));

    await expect(new RestPlatformAdminRepository().getAggregate()).rejects.toThrow(
      "PLATFORM_AGGREGATE_SOURCE_UNAVAILABLE",
    );
  });
});
