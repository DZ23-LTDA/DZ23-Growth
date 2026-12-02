import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api", () => ({ api }));

import type { Party } from "./api";
import { listAllParties, partyToClient } from "./lookups";

/** F2-I4: pessoas do domínio novo no lugar do recurso antigo `contacts`. */
function party(partial: Partial<Party> = {}): Party {
  return {
    id: "p-1", kind: "pj", roles: ["customer"], name: "Padaria Sol Ltda", tradeName: "Padaria Sol", taxpayerIndicator: "contribuinte",
    email: "contato@padaria.test", phone: "1133334444", mobile: "11999990000", tags: ["vip"], addresses: [
      { kind: "principal", street: "Rua A", number: "10", city: "São Paulo", state: "SP", postalCode: "01000000", cityIbge: "3550308" },
    ], contacts: [], creditLimitCents: null, creditStatus: "sem_consulta", active: true, ownerId: "u-1", isDemo: false,
    document: { kind: "cnpj", value: "12345678000195" }, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
    ...partial,
  };
}

describe("partyToClient (F2-I4)", () => {
  it("leva nome, nome fantasia, contato, documento, cidade e endereço fiscal sem inventar status", () => {
    expect(partyToClient(party())).toEqual({
      id: "p-1", name: "Padaria Sol Ltda", company: "Padaria Sol", email: "contato@padaria.test", phone: "11999990000",
      document: "12345678000195", city: "São Paulo/SP", status: "Ativo", tags: ["vip"], createdAt: "2026-12-01T00:00:00.000Z",
      skillFields: { logradouro: "Rua A", numero: "10", cidade: "São Paulo", codigoMunicipio: "3550308", uf: "SP", cep: "01000000" },
    });
    expect(partyToClient(party({ active: false })).status).toBe("Inativo");
  });

  it("CPF mascarado (quem não edita a pessoa) não vira documento", () => {
    expect(partyToClient(party({ document: { kind: "cpf", value: "***.456.789-**", masked: true } })).document).toBeUndefined();
  });
});

describe("listAllParties (F2-I4)", () => {
  beforeEach(() => {
    api.get.mockReset();
  });

  it("pagina /api/parties de 100 em 100 até acabar e nunca chama /api/contacts", async () => {
    const page = (n: number, count: number) => ({ success: true, data: { items: Array.from({ length: count }, (_, i) => party({ id: `p-${n}-${i}` })), total: 150, page: n, pageSize: 100 } });
    api.get.mockImplementation(async (_path: string, options: { query: { page: number } }) => page(options.query.page, options.query.page === 1 ? 100 : 50));
    const items = await listAllParties("customer");
    expect(items).toHaveLength(150);
    expect(api.get.mock.calls.map(([path, options]) => [path, options.query.role, options.query.page, options.query.pageSize])).toEqual([
      ["/api/parties", "customer", 1, 100],
      ["/api/parties", "customer", 2, 100],
    ]);
  });
});
