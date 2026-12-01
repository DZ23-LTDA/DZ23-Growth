import { describe, expect, it } from "vitest";

import { accessDecision } from "../../e2e/helpers/access-denials";

/**
 * F1-FIX12 item 5: a API simulada do e2e responde como o servidor para cada perfil pronto. O FIX9
 * só negava `/api/<recurso>` de um nível e negava prefixos inteiros que o servidor não nega.
 */
describe("e2e: negações simuladas iguais às do servidor (F1-FIX12 item 5)", () => {
  it("nega o detalhe `/api/<recurso>/<id>` de recurso que o perfil não vê", () => {
    expect(accessDecision("vendedor", "/api/finance/abc")).toEqual({ kind: "deny" });
    expect(accessDecision("vendedor", "/api/finance")).toEqual({ kind: "deny" });
    expect(accessDecision("contador", "/api/contacts/abc")).toBeNull();
    expect(accessDecision("contador", "/api/tasks/abc")).toEqual({ kind: "deny" });
  });

  it("lista de módulos é de todo membro; o detalhe do módulo exige configurações", () => {
    expect(accessDecision("vendedor", "/api/modules")).toBeNull();
    expect(accessDecision("vendedor", "/api/modules/m1")).toEqual({ kind: "deny" });
  });

  it("não nega o que o servidor permite: inbox, movimentos de estoque, caixa atual, empresas e usuários", () => {
    for (const path of ["/api/inbox/conversations", "/api/inventory/movements", "/api/pos/register/current", "/api/companies", "/api/users", "/api/companies/c1/settings", "/api/whatsapp/status"]) {
      expect(accessDecision("contador", path), path).toBeNull();
    }
  });

  it("onde o servidor esvazia a lista, a simulação devolve vazio (não 403)", () => {
    expect(accessDecision("contador", "/api/pos/sales")).toEqual({ kind: "empty" });
    expect(accessDecision("contador", "/api/pos/cash-movements")).toEqual({ kind: "empty" });
    expect(accessDecision("vendedor", "/api/developer/api-keys")).toEqual({ kind: "empty" });
  });

  it("perfis de acesso exigem users.edit; o dono vê tudo", () => {
    expect(accessDecision("vendedor", "/api/access/profiles")).toEqual({ kind: "deny" });
    expect(accessDecision("dono", "/api/finance/abc")).toBeNull();
    expect(accessDecision("dono", "/api/access/profiles")).toBeNull();
  });
});
