import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DRAFT_KEY_PREFIX,
  DRAFT_TTL_MS,
  NEVER_SAVED_FIELD_PATTERNS,
  buildDraftKey,
  clearDrafts,
  isNeverSavedField,
  loadDraft,
  lockDrafts,
  removeDraft,
  saveDraft,
  stripNeverSavedFields,
  type DraftScope,
} from "./draft-storage";
import { enterDrafts, storedDraft } from "./draft-test-utils";

const empresaA: DraftScope = { tenantId: "ws-a", companyId: "empresa-a", userId: "usuario-1" };
const empresaB: DraftScope = { tenantId: "ws-b", companyId: "empresa-b", userId: "usuario-1" };

describe("draft-storage", () => {
  beforeEach(async () => {
    for (const scope of [empresaA, empresaB, { ...empresaA, userId: "usuario-2" }]) await enterDrafts(scope);
  });
  afterEach(() => vi.useRealTimers());

  it("monta a chave por tenant, empresa, usuário e formulário", () => {
    expect(buildDraftKey(empresaA, "contratos:novo")).toBe(
      `${DRAFT_KEY_PREFIX}ws-a:empresa-a:usuario-1:contratos:novo`,
    );
    expect(DRAFT_KEY_PREFIX).toBe("dz23:draft:");
  });

  it("protege a chave contra ids com dois-pontos", () => {
    const chave = buildDraftKey({ tenantId: "t:1", companyId: "c", userId: "u" }, "f");
    expect(chave).toBe("dz23:draft:t%3A1:c:u:f");
  });

  it("F2-FIX13: com a lista fechada de campos, só eles vão para o storage (o resto nunca é gravado)", () => {
    saveDraft(empresaA, "pessoas:novo", { kind: "pf", name: "Maria Souza", email: "maria@exemplo.test", addresses: [{ street: "Rua das Flores" }], paymentTermsDays: "30" }, [], ["kind", "paymentTermsDays"]);
    expect(loadDraft(empresaA, "pessoas:novo")?.values).toEqual({ kind: "pf", paymentTermsDays: "30" });
  });

  it("salva e lê o rascunho só no mesmo escopo", () => {
    saveDraft(empresaA, "clientes:novo", { nome: "Padaria Sol" });
    expect(loadDraft(empresaA, "clientes:novo")?.values).toEqual({ nome: "Padaria Sol" });
    expect(loadDraft(empresaB, "clientes:novo")).toBeNull();
    expect(loadDraft({ ...empresaA, userId: "usuario-2" }, "clientes:novo")).toBeNull();
  });

  it("expira em 7 dias e apaga a chave vencida", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
    saveDraft(empresaA, "clientes:novo", { nome: "Padaria Sol" });
    vi.setSystemTime(new Date(Date.parse("2026-12-01T10:00:00Z") + DRAFT_TTL_MS + 1));
    expect(loadDraft(empresaA, "clientes:novo")).toBeNull();
    expect(localStorage.getItem(buildDraftKey(empresaA, "clientes:novo"))).toBeNull();
  });

  it("ignora conteúdo corrompido sem quebrar", async () => {
    lockDrafts();
    localStorage.setItem(buildDraftKey(empresaA, "x"), "{não é json");
    await enterDrafts(empresaA);
    expect(loadDraft(empresaA, "x")).toBeNull();
  });

  it("remove o rascunho de um formulário", () => {
    saveDraft(empresaA, "clientes:novo", { nome: "Padaria Sol" });
    removeDraft(empresaA, "clientes:novo");
    expect(loadDraft(empresaA, "clientes:novo")).toBeNull();
  });

  describe("lista de campos que nunca são salvos", () => {
    it.each([
      "senha", "novaSenha", "password", "confirmPassword", "passwd", "token", "accessToken",
      "refresh_token", "segredo", "clientSecret", "certificado", "certificatePassword", "cartao",
      "cartão", "numeroCartao", "cardNumber", "card_holder", "cvv", "cvc", "codigoSeguranca",
      "securityCode", "pin", "apiKey", "api_key", "chavePrivada", "privateKey", "otp", "totpCode",
    ])("%s nunca é salvo", (campo) => {
      expect(isNeverSavedField(campo)).toBe(true);
    });

    it.each(["nome", "email", "empresa", "company", "descricao", "valor", "shipping", "cnpj", "observacoes"])(
      "%s é salvo normalmente",
      (campo) => {
        expect(isNeverSavedField(campo)).toBe(false);
      },
    );

    it("exporta os padrões para revisão", () => {
      expect(NEVER_SAVED_FIELD_PATTERNS.length).toBeGreaterThan(5);
    });

    it("tira campos sensíveis, inclusive aninhados e os informados pelo formulário", () => {
      const limpo = stripNeverSavedFields(
        {
          nome: "Ana",
          senha: "segredo-1",
          pagamento: { numeroCartao: "4111111111111111", cvv: "123", titular: "Ana" },
          contatos: [{ email: "a@b.c", token: "t-1" }],
          observacaoInterna: "não salvar",
        },
        ["observacaoInterna"],
      );
      expect(limpo).toEqual({ nome: "Ana", pagamento: { titular: "Ana" }, contatos: [{ email: "a@b.c" }] });
    });

    it("o rascunho nunca recebe senha, token ou cartão", async () => {
      saveDraft(empresaA, "acesso:novo", {
        email: "dono@empresa.test",
        password: "Senha@123",
        accessToken: "tok-xyz",
        cardNumber: "4111111111111111",
      });
      await storedDraft(empresaA, "acesso:novo");
      lockDrafts();
      await enterDrafts(empresaA);
      const bruto = JSON.stringify(loadDraft(empresaA, "acesso:novo"));
      expect(bruto).toContain("dono@empresa.test");
      expect(bruto).not.toContain("Senha@123");
      expect(bruto).not.toContain("tok-xyz");
      expect(bruto).not.toContain("4111111111111111");
    });
  });

  describe("clearDrafts (usada pela troca de empresa e pelo logout)", () => {
    it("sem filtro apaga todos os rascunhos e preserva outras chaves", () => {
      saveDraft(empresaA, "f1", { a: 1 });
      saveDraft(empresaB, "f2", { b: 2 });
      localStorage.setItem("dz23.auth", "{}");
      expect(clearDrafts()).toBe(2);
      expect(loadDraft(empresaA, "f1")).toBeNull();
      expect(loadDraft(empresaB, "f2")).toBeNull();
      expect(localStorage.getItem("dz23.auth")).toBe("{}");
    });

    it("com filtro apaga só o escopo pedido", () => {
      saveDraft(empresaA, "f1", { a: 1 });
      saveDraft(empresaB, "f2", { b: 2 });
      expect(clearDrafts({ companyId: "empresa-a" })).toBe(1);
      expect(loadDraft(empresaA, "f1")).toBeNull();
      expect(loadDraft(empresaB, "f2")?.values).toEqual({ b: 2 });
    });

    it("filtra por usuário", () => {
      saveDraft(empresaA, "f1", { a: 1 });
      saveDraft({ ...empresaA, userId: "usuario-2" }, "f1", { a: 2 });
      expect(clearDrafts({ userId: "usuario-2" })).toBe(1);
      expect(loadDraft(empresaA, "f1")?.values).toEqual({ a: 1 });
    });
  });
});
