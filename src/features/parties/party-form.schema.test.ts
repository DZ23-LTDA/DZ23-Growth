import { describe, expect, it } from "vitest";

import type { Party } from "./api";
import {
  emptyPartyForm,
  partyFormToCreateBody,
  partyFormToUpdateBody,
  partyToForm,
  validatePartyForm,
  type PartyFormValues,
} from "./party-form.schema";

/** CPF/CNPJ sintéticos com dígito verificador válido (só em teste). */
const CPF_VALIDO = "529.982.247-25";
const CNPJ_VALIDO = "11.222.333/0001-81";

function form(overrides: Partial<PartyFormValues> = {}): PartyFormValues {
  return { ...emptyPartyForm("customer"), name: "Maria Souza", ...overrides };
}

describe("party-form.schema (F2-G1)", () => {
  it("nome é obrigatório", () => {
    expect(validatePartyForm(form({ name: "  " }))).toMatchObject({ name: "Informe o nome." });
  });

  it("CPF com dígito errado dá erro no campo documento", () => {
    const errors = validatePartyForm(form({ kind: "pf", document: "529.982.247-26" }));
    expect(errors.document).toMatch(/CPF inválido/u);
  });

  it("pessoa física com CNPJ e jurídica com CPF são recusadas com a próxima ação", () => {
    expect(validatePartyForm(form({ kind: "pf", document: CNPJ_VALIDO })).document).toMatch(/pessoa física usa CPF/u);
    expect(validatePartyForm(form({ kind: "pj", document: CPF_VALIDO })).document).toMatch(/empresa usa CNPJ/u);
  });

  it("documento vazio é aceito; CPF e CNPJ válidos passam", () => {
    expect(validatePartyForm(form({ kind: "pf", document: "" }))).toEqual({});
    expect(validatePartyForm(form({ kind: "pf", document: CPF_VALIDO }))).toEqual({});
    expect(validatePartyForm(form({ kind: "pj", document: CNPJ_VALIDO }))).toEqual({});
  });

  it("inscrição estadual exige a UF; e-mail e limite de crédito são conferidos", () => {
    const errors = validatePartyForm(form({ stateRegistration: "110042490114", stateRegistrationUf: "", email: "x@", creditLimit: "abc" }));
    expect(errors.stateRegistrationUf).toBe("Escolha a UF da inscrição estadual.");
    expect(errors.email).toBe("E-mail em formato inválido.");
    expect(errors.creditLimit).toBe("Valor inválido. Use, por exemplo, 1.500,00.");
  });

  it("contato sem nome e prazo fracionado são recusados", () => {
    const errors = validatePartyForm(form({
      paymentTermsDays: "2,5",
      contacts: [{ name: "", role: "", email: "", phone: "", isBilling: true }],
    }));
    expect(errors["contacts.0.name"]).toBe("Informe o nome do contato.");
    expect(errors.paymentTermsDays).toBe("Prazo em dias inteiros (0 a 3650).");
  });

  it("o POST leva centavos inteiros, o documento sem máscara e só o que foi preenchido", () => {
    const body = partyFormToCreateBody(
      form({
        kind: "pj",
        document: CNPJ_VALIDO,
        creditLimit: "1.500,50",
        paymentTermsDays: "30",
        tags: "vip, atacado ,",
        addresses: [{ kind: "principal", postalCode: "01001-000", street: "Praça da Sé", number: "1", complement: "", district: "Sé", city: "São Paulo", state: "SP" }],
        contacts: [{ name: "Ana", role: "Financeiro", email: "ana@exemplo.com", phone: "", isBilling: true }],
      }),
      "chave-idempotente-1",
    );
    expect(body).toEqual({
      idempotencyKey: "chave-idempotente-1",
      kind: "pj",
      roles: ["customer"],
      name: "Maria Souza",
      document: "11222333000181",
      taxpayerIndicator: "nao_contribuinte",
      tags: ["vip", "atacado"],
      creditLimitCents: 150050,
      paymentTermsDays: 30,
      active: true,
      addresses: [{ kind: "principal", postalCode: "01001000", street: "Praça da Sé", number: "1", district: "Sé", city: "São Paulo", state: "SP" }],
      contacts: [{ name: "Ana", role: "Financeiro", email: "ana@exemplo.com", isBilling: true }],
    });
  });

  it("o PATCH limpa com null o que foi apagado e não reenvia CPF mascarado", () => {
    const party: Party = {
      id: "p1", kind: "pf", roles: ["customer"], name: "João", email: "joao@exemplo.com",
      document: { kind: "cpf", value: "***.982.247-**", masked: true },
      taxpayerIndicator: "nao_contribuinte", tags: [], addresses: [], contacts: [],
      creditLimitCents: 10000, creditStatus: "sem_consulta", active: true, ownerId: "u1", isDemo: false,
      createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z",
    };
    const values = partyToForm(party);
    expect(values.document).toBe("***.982.247-**");
    expect(values.documentLocked).toBe(true);
    expect(values.creditLimit).toBe("100,00");
    const body = partyFormToUpdateBody({ ...values, email: "", creditLimit: "" });
    expect(body).not.toHaveProperty("document");
    expect(body.email).toBeNull();
    expect(body.creditLimitCents).toBeNull();
    expect(body).not.toHaveProperty("idempotencyKey");
  });

  it("CPF mascarado não é validado como documento (a pessoa não vê o CPF inteiro)", () => {
    const values = { ...form({ kind: "pf" }), document: "***.982.247-**", documentLocked: true };
    expect(validatePartyForm(values)).toEqual({});
  });

  describe("pessoa no exterior (ONB-T16)", () => {
    const foreign = (overrides: Partial<PartyFormValues> = {}) => form({ kind: "estrangeiro", ...overrides });
    const address = (overrides: Partial<PartyFormValues["addresses"][number]> = {}) => ({
      kind: "principal" as const, postalCode: "", street: "5th Avenue", number: "10", complement: "", district: "", city: "New York", state: "NY", country: "US", countryBacen: "2496", ...overrides,
    });

    it("o NIF vai no POST e o motivo não; com o motivo, vai só o motivo", () => {
      expect(partyFormToCreateBody(foreign({ foreignTaxId: "  US-123.45/6  " }), "k")).toMatchObject({ kind: "estrangeiro", foreignTaxId: "US-123.45/6" });
      expect(partyFormToCreateBody(foreign({ foreignTaxId: "US-123.45/6" }), "k")).not.toHaveProperty("foreignTaxIdAbsenceReason");
      const withReason = partyFormToCreateBody(foreign({ foreignTaxIdAbsenceReason: "1" }), "k");
      expect(withReason).toMatchObject({ foreignTaxIdAbsenceReason: "1" });
      expect(withReason).not.toHaveProperty("foreignTaxId");
    });

    it("quem não é estrangeiro nunca envia NIF nem motivo; no PATCH os dois saem com null", () => {
      const body = partyFormToCreateBody(form({ kind: "pf", foreignTaxId: "sobrou", foreignTaxIdAbsenceReason: "2" }), "k");
      expect(body).not.toHaveProperty("foreignTaxId");
      expect(body).not.toHaveProperty("foreignTaxIdAbsenceReason");
      const patch = partyFormToUpdateBody(form({ kind: "pf", foreignTaxId: "sobrou", foreignTaxIdAbsenceReason: "2" }));
      expect(patch.foreignTaxId).toBeNull();
      expect(patch.foreignTaxIdAbsenceReason).toBeNull();
      expect(partyFormToUpdateBody(foreign({ foreignTaxId: "X1234" })).foreignTaxIdAbsenceReason).toBeNull();
    });

    it("formato: NIF de até 40 caracteres (letras, dígitos, . : / - e espaço); NIF e motivo juntos são recusados; o resto é do servidor", () => {
      expect(validatePartyForm(foreign({ foreignTaxId: "A".repeat(41) })).foreignTaxId).toBe("O NIF tem até 40 caracteres, só letras, números e . : / - (espaço também).");
      expect(validatePartyForm(foreign({ foreignTaxId: "NIF#1" })).foreignTaxId).toBe("O NIF tem até 40 caracteres, só letras, números e . : / - (espaço também).");
      expect(validatePartyForm(foreign({ foreignTaxId: "X1234", foreignTaxIdAbsenceReason: "0" })).foreignTaxIdAbsenceReason).toBe("Informe o NIF ou o motivo de não ter, não os dois.");
      expect(validatePartyForm(foreign({ foreignTaxId: "A".repeat(40) }))).toEqual({});
      expect(validatePartyForm(foreign({ foreignTaxIdAbsenceReason: "2" }))).toEqual({});
      expect(validatePartyForm(foreign())).toEqual({});
    });

    it("endereço: país em 2 letras e código do Banco Central em 4 dígitos; estrangeiro com endereço sem país é recusado", () => {
      expect(validatePartyForm(foreign({ addresses: [address({ country: "USA" })] }))["addresses.0.country"]).toBe("Use a sigla do país com 2 letras, como US.");
      expect(validatePartyForm(foreign({ addresses: [address({ countryBacen: "24" })] }))["addresses.0.countryBacen"]).toBe("O código do país no Banco Central tem 4 dígitos.");
      expect(validatePartyForm(foreign({ addresses: [address({ country: "" })] }))["addresses.0.country"]).toBe("Informe o país do endereço (sigla de 2 letras, como US).");
      expect(validatePartyForm(foreign({ addresses: [address()] }))).toEqual({});
      // Endereço do Brasil e sem código do Banco Central segue valendo como sempre.
      expect(validatePartyForm(form({ addresses: [address({ country: "BR", countryBacen: "", state: "SP" })] }))).toEqual({});
    });

    it("o país vai no corpo só quando não é o Brasil (padrão do servidor) e o código do Banco Central quando existe", () => {
      const body = partyFormToCreateBody(foreign({ addresses: [address({ country: "us" })] }), "k");
      expect(body.addresses).toEqual([{ kind: "principal", street: "5th Avenue", number: "10", city: "New York", state: "NY", country: "US", countryBacen: "2496" }]);
      const brazil = partyFormToCreateBody(form({ addresses: [address({ country: "BR", countryBacen: "1058", state: "SP" })] }), "k");
      expect(brazil.addresses).toEqual([{ kind: "principal", street: "5th Avenue", number: "10", city: "New York", state: "SP", countryBacen: "1058" }]);
    });

    it("o cadastro lido volta ao formulário com NIF, motivo, país e código do Banco Central", () => {
      const party: Party = {
        id: "p2", kind: "estrangeiro", roles: ["customer"], name: "Acme Inc", foreignTaxIdAbsenceReason: "2",
        taxpayerIndicator: "nao_contribuinte", tags: [], contacts: [], creditLimitCents: null, creditStatus: "sem_consulta", active: true, ownerId: "u1", isDemo: false,
        addresses: [{ id: "a1", kind: "principal", street: "5th Avenue", country: "US", countryBacen: "2496" }],
        createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z",
      };
      const values = partyToForm(party);
      expect(values).toMatchObject({ foreignTaxId: "", foreignTaxIdAbsenceReason: "2" });
      expect(values.addresses[0]).toMatchObject({ country: "US", countryBacen: "2496" });
      expect(partyToForm({ ...party, foreignTaxId: "US-1", foreignTaxIdAbsenceReason: undefined, addresses: [] })).toMatchObject({ foreignTaxId: "US-1", foreignTaxIdAbsenceReason: "" });
      // Sem país no cadastro (registros antigos): o Brasil, como o servidor.
      expect(partyToForm({ ...party, addresses: [{ kind: "principal", street: "Rua" }] }).addresses[0]).toMatchObject({ country: "BR", countryBacen: "" });
    });
  });
});
