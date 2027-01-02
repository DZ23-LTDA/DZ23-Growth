import { describe, expect, it } from "vitest";

import { ACCESS_ACTIONS, ACCESS_RESOURCES, COMPANY_WIDE_RESOURCES, supportsOwnOnly } from "../../../backend/shared/src/access-control";
import { ApiError } from "@/lib/http/ApiError";

import {
  RESOURCE_DESCRIPTIONS,
  RESOURCE_LABELS,
  closedByOwnOnly,
  draftFromProfile,
  duplicateDraft,
  emptyDraft,
  explainAccessProfileError,
  previewVisibleScreens,
  resolveClosedArea,
  toggleAction,
  toggleOwnOnly,
  toInput,
} from "./access-profiles-model";

function serverError(httpStatus: number, serverCode: string, message = "mensagem do servidor"): ApiError {
  return new ApiError({ code: httpStatus === 403 ? "forbidden" : "conflict", httpStatus, message, details: { serverCode } });
}

describe("\"só os próprios\" nas áreas da empresa inteira", () => {
  it("a marca antiga fecha a área em toda área da empresa inteira, e só nelas", () => {
    for (const resource of ACCESS_RESOURCES) {
      const marked = closedByOwnOnly([{ resource, actions: [...ACCESS_ACTIONS], ownOnly: true }]);
      expect(marked, resource).toEqual(supportsOwnOnly(resource) ? [] : [resource]);
      expect(closedByOwnOnly([{ resource, actions: [...ACCESS_ACTIONS], ownOnly: false }]), resource).toEqual([]);
    }
    for (const area of ["payment_batches", "reconciliation", "bank_accounts", "users"] as const) expect(COMPANY_WIDE_RESOURCES).toContain(area);
  });

  it("a prévia não mostra tela de área fechada, e quem administra escolhe liberar tudo ou tirar", () => {
    const draft = { ...emptyDraft(), name: "Antigo", grants: { payment_batches: { actions: ["view" as const, "create" as const], ownOnly: true } } };
    const open = { ...draft, grants: { payment_batches: { ...draft.grants.payment_batches, ownOnly: false } } };
    expect(previewVisibleScreens(draft).screens.length).toBeLessThan(previewVisibleScreens(open).screens.length);
    expect(toInput(resolveClosedArea(draft, "payment_batches", "all")).grants).toEqual([{ resource: "payment_batches", actions: ["view", "create"], ownOnly: false }]);
    expect(toInput(resolveClosedArea(draft, "payment_batches", "none")).grants).toEqual([]);
  });

  it("a recusa do servidor vira frase simples", () => {
    expect(explainAccessProfileError(serverError(400, "ACCESS_OWN_ONLY_UNSUPPORTED")).reason).toMatch(/empresa inteira/u);
  });
});

describe("rótulos", () => {
  it("todo recurso do servidor tem nome em português", () => {
    for (const resource of ACCESS_RESOURCES) {
      expect(RESOURCE_LABELS[resource], resource).toMatch(/\S/u);
    }
  });

  it("F3-A1: recursos do financeiro novo com nome e descrição do que cada ação faz", () => {
    expect(RESOURCE_LABELS.charges).toBe("Cobranças");
    expect(RESOURCE_LABELS.reconciliation).toBe("Conciliação bancária");
    expect(RESOURCE_LABELS.payment_batches).toBe("Pagamentos em lote");
    expect(RESOURCE_LABELS.finance_setup).toBe("Configurações do financeiro");
    for (const resource of ["charges", "reconciliation", "payment_batches", "finance_setup"] as const) {
      expect(RESOURCE_DESCRIPTIONS[resource], resource).toMatch(/\S/u);
    }
    expect(RESOURCE_DESCRIPTIONS.payment_batches).toContain("Aprovar");
    expect(RESOURCE_DESCRIPTIONS.reconciliation).toContain("desfaz");
  });

  it("F4-A1: configurações fiscais e notas recebidas com nome e descrição do que cada ação faz", () => {
    expect(RESOURCE_LABELS.fiscal_setup).toBe("Configurações fiscais");
    expect(RESOURCE_LABELS.fiscal_received).toBe("Notas recebidas");
    for (const resource of ["fiscal", "fiscal_setup", "fiscal_received"] as const) {
      expect(RESOURCE_DESCRIPTIONS[resource], resource).toMatch(/\S/u);
    }
    expect(RESOURCE_DESCRIPTIONS.fiscal).toContain("Criar emite");
    expect(RESOURCE_DESCRIPTIONS.fiscal_setup).toContain("Aprovar liga a produção");
    expect(RESOURCE_DESCRIPTIONS.fiscal_received).toContain("Editar manifesta");
  });

  it("F5-A1: ordens de serviço com nome e o que cada ação faz em compras, estoque, caixa, agenda e OS", () => {
    expect(RESOURCE_LABELS.service_orders).toBe("Ordens de serviço");
    for (const resource of ["purchases", "inventory", "pos", "calendar", "service_orders"] as const) {
      expect(RESOURCE_DESCRIPTIONS[resource], resource).toMatch(/\S/u);
    }
    expect(RESOURCE_DESCRIPTIONS.purchases).toContain("Aprovar aprova o pedido");
    expect(RESOURCE_DESCRIPTIONS.inventory).toContain("Aprovar aprova o inventário");
    expect(RESOURCE_DESCRIPTIONS.pos).toContain("Aprovar reabre o turno");
    expect(RESOURCE_DESCRIPTIONS.service_orders).toContain("Aprovar fatura");
    expect(RESOURCE_DESCRIPTIONS.service_orders).toContain("técnico ou o vendedor");
  });
});

describe("matriz do perfil", () => {
  it("marcar criar marca ver junto (não existe criar sem ver)", () => {
    const draft = toggleAction(emptyDraft(), "customers", "create", true);
    expect(toInput(draft).grants).toEqual([{ resource: "customers", actions: ["view", "create"], ownOnly: false }]);
  });

  it("desmarcar ver tira todas as ações do recurso", () => {
    let draft = toggleAction(emptyDraft(), "sales", "edit", true);
    draft = toggleAction(draft, "sales", "view", false);
    expect(toInput(draft).grants).toEqual([]);
  });

  it("'só os próprios registros' vai junto do recurso", () => {
    let draft = toggleAction(emptyDraft(), "sales", "view", true);
    draft = toggleOwnOnly(draft, "sales", true);
    expect(toInput(draft).grants).toEqual([{ resource: "sales", actions: ["view"], ownOnly: true }]);
  });

  it("ações saem na ordem do servidor e o nome sem espaços nas pontas", () => {
    let draft = { ...emptyDraft(), name: "  Caixa da loja  " };
    draft = toggleAction(draft, "pos", "delete", true);
    draft = toggleAction(draft, "pos", "create", true);
    expect(toInput(draft)).toEqual({
      name: "Caixa da loja",
      grants: [{ resource: "pos", actions: ["view", "create", "delete"], ownOnly: false }],
      scopes: { bankAccountIds: "all", costCenterIds: "all" },
    });
  });

  it("duplicar copia as concessões e os escopos com outro nome, sem o id", () => {
    const base = draftFromProfile({
      id: "p1", name: "Vendedor", presetKey: "vendedor", isSystem: true,
      grants: [{ resource: "sales", actions: ["view", "edit"], ownOnly: true }],
      scopes: { bankAccountIds: ["ba1"], costCenterIds: "all" },
    });
    const copy = duplicateDraft(base);
    expect(copy.id).toBeNull();
    expect(copy.name).toBe("Cópia de Vendedor");
    expect(toInput(copy).grants).toEqual([{ resource: "sales", actions: ["view", "edit"], ownOnly: true }]);
    expect(toInput(copy).scopes).toEqual({ bankAccountIds: ["ba1"], costCenterIds: "all" });
  });
});

describe("prévia 'O que esta pessoa vê'", () => {
  it("lista as telas do menu que o perfil abre, com o Início sempre", () => {
    let draft = toggleAction(emptyDraft(), "pos", "view", true);
    draft = toggleAction(draft, "customers", "view", true);
    const preview = previewVisibleScreens(draft);
    expect(preview.screens).toEqual(expect.arrayContaining(["Início", "Caixa", "Clientes"]));
    expect(preview.screens).not.toContain("Financeiro");
  });

  it("avisa quando vê só os próprios registros e quando há escopo de conta ou centro de custo", () => {
    let draft = toggleAction(emptyDraft(), "sales", "view", true);
    draft = toggleOwnOnly(draft, "sales", true);
    draft = { ...draft, scopes: { bankAccountIds: ["ba1"], costCenterIds: "all" } };
    const preview = previewVisibleScreens(draft, { bankAccounts: { ba1: "Conta Itaú" } });
    expect(preview.notes).toContain("Em Vendas, só os registros que a própria pessoa criou.");
    expect(preview.notes).toContain("No financeiro, só as contas bancárias: Conta Itaú.");
  });
});

describe("erros: motivo e o que fazer", () => {
  it.each([
    [409, "PROFILE_NAME_TAKEN", /já existe um perfil com este nome/i, /outro nome/i],
    [409, "PROFILE_SYSTEM_IMMUTABLE", /perfil pronto não muda/i, /duplicar perfil/i],
    [409, "PROFILE_IN_USE", /em uso/i, /troque o perfil/i],
    [409, "LAST_OWNER", /^A empresa precisa de pelo menos um dono\.$/u, /dê o perfil dono a outra pessoa/i],
    [409, "MEMBER_PROFILE_FROM_TENANT_ROLE", /papel dela no grupo de empresas/i, /equipe/i],
    [403, "ACCESS_OWNER_REQUIRED", /só um dono/i, /peça a um dono/i],
  ])("%s %s", (status, code, reason, next) => {
    const explained = explainAccessProfileError(serverError(status, code));
    expect(explained.reason).toMatch(reason);
    expect(explained.next).toMatch(next);
  });

  it("erro desconhecido ou de rede ainda diz o que fazer", () => {
    const explained = explainAccessProfileError(new ApiError({ code: "network", message: "offline" }));
    expect(explained.reason).toMatch(/não foi possível/i);
    expect(explained.next).toMatch(/tente de novo/i);
  });
});
