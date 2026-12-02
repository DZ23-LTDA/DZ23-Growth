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
});
