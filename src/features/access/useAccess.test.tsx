import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import type { EffectiveAccess } from "../../../backend/shared/src/access-control";
import { useAuthStore } from "@/stores/authStore";
import type { Tenant } from "@/types/tenant";

import { canAccess, useAccess } from "./useAccess";

function tenantOf(companyId: string): Tenant {
  return {
    company: {
      id: companyId,
      name: `Empresa ${companyId}`,
      slug: companyId,
      plan: "growth",
      branding: { brandName: companyId, accent: "#2563eb" },
      createdAt: null,
    },
    workspace: { id: `ws-${companyId}`, companyId, name: "ws", slug: "ws" },
    membership: { id: `m-${companyId}`, userId: "u1", companyId, workspaceId: `ws-${companyId}`, role: "viewer" },
  };
}

const vendedor: EffectiveAccess = {
  profileId: "p-vendedor",
  profileName: "Vendedor",
  isOwner: false,
  grants: [
    { resource: "customers", actions: ["view", "create", "edit"], ownOnly: false },
    { resource: "sales", actions: ["view", "create", "edit"], ownOnly: true },
  ],
  scopes: { bankAccountIds: "all", costCenterIds: "all" },
};

const dono: EffectiveAccess = {
  profileId: "p-dono",
  profileName: "Dono",
  isOwner: true,
  grants: [],
  scopes: { bankAccountIds: "all", costCenterIds: "all" },
};

function hydrate(access: EffectiveAccess | null, companyId = "empresa-a", ready = true) {
  useAuthStore.setState({
    accessToken: "token",
    tenant: tenantOf(companyId),
    selectedCompanyId: companyId,
    access,
    accessCompanyId: access ? companyId : null,
    ready,
  });
}

afterEach(() => {
  // Desmonta antes de limpar a sessão (limpar com o hook montado atualiza fora de act).
  cleanup();
  useAuthStore.getState().clear();
  useAuthStore.setState({ ready: false });
});

describe("canAccess (regra pura, igual à do servidor)", () => {
  it("dono pode tudo", () => {
    expect(canAccess(dono, "finance_payables", "delete")).toBe(true);
  });

  it("sem concessão do recurso, nega", () => {
    expect(canAccess(vendedor, "finance_receivables", "view")).toBe(false);
  });

  it("só a ação concedida passa; a ação padrão é ver", () => {
    expect(canAccess(vendedor, "customers")).toBe(true);
    expect(canAccess(vendedor, "customers", "create")).toBe(true);
    expect(canAccess(vendedor, "customers", "delete")).toBe(false);
  });

  it("'só os próprios' ainda deixa ver a tela (o servidor filtra os registros)", () => {
    expect(canAccess(vendedor, "sales", "view")).toBe(true);
  });

  it("sem acesso conhecido, nega (falha fechada)", () => {
    expect(canAccess(null, "customers", "view")).toBe(false);
  });
});

describe("useAccess", () => {
  it("lê o acesso efetivo que veio do /me e responde can()", () => {
    hydrate(vendedor);
    const { result } = renderHook(() => useAccess());
    expect(result.current.status).toBe("ready");
    expect(result.current.access?.profileName).toBe("Vendedor");
    expect(result.current.can("customers", "create")).toBe(true);
    expect(result.current.can("products", "create")).toBe(false);
  });

  it("enquanto o /me não chegou, fica carregando e nega tudo", () => {
    hydrate(null, "empresa-a", false);
    const { result } = renderHook(() => useAccess());
    expect(result.current.status).toBe("loading");
    expect(result.current.can("customers")).toBe(false);
  });

  it("/me chegou sem acesso: erro (o servidor não conseguiu ler o perfil)", () => {
    hydrate(null);
    const { result } = renderHook(() => useAccess());
    expect(result.current.status).toBe("error");
    expect(result.current.can("customers")).toBe(false);
  });

  it("acesso de outra empresa nunca vale para a empresa atual (troca sem resíduo)", () => {
    hydrate(dono, "empresa-a");
    useAuthStore.setState({ tenant: tenantOf("empresa-b"), selectedCompanyId: "empresa-b" });
    const { result } = renderHook(() => useAccess());
    expect(result.current.status).toBe("loading");
    expect(result.current.access).toBeNull();
    expect(result.current.can("customers")).toBe(false);
  });

  it("atualiza quando o /me traz outro perfil", () => {
    hydrate(vendedor);
    const { result } = renderHook(() => useAccess());
    expect(result.current.can("finance_payables")).toBe(false);
    act(() => useAuthStore.getState().setSession({ access: dono, accessCompanyId: "empresa-a" }));
    expect(result.current.can("finance_payables")).toBe(true);
  });
});

describe("área da empresa inteira", () => {
  it("com \"só os próprios\" a tela não aparece; sem a marca, aparece", () => {
    const access = (ownOnly: boolean): EffectiveAccess => ({ ...vendedor, grants: [{ resource: "payment_batches", actions: ["view"], ownOnly }] });
    expect(canAccess(access(true), "payment_batches", "view")).toBe(false);
    expect(canAccess(access(false), "payment_batches", "view")).toBe(true);
  });
});
