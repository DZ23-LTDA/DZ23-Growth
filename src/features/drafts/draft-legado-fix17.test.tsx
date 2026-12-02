import { render, screen } from "@testing-library/react";
import { useMemo, type ReactNode } from "react";
import { beforeEach, describe, expect, it } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import type { Tenant } from "@/types/tenant";

import { buildDraftKey, loadDraft, type DraftScope } from "./draft-storage";
import { useDraftForm } from "./useDraftForm";

/*
 * F2-FIX17 (parecer J3): rascunho gravado ANTES da FIX13 (sem a lista fechada `savedFields`) guardava o
 * formulário inteiro — nome, e-mail, endereço da pessoa. A lista só valia ao GRAVAR; ao carregar, o
 * rascunho antigo voltava inteiro e ficava no localStorage até o próximo autosave ou os 7 dias.
 * Agora, ao carregar, o mesmo filtro (lista fechada + campos proibidos) é aplicado e o rascunho é
 * regravado só com o permitido — ou apagado, se não sobra nada.
 */
const scope: DraftScope = { tenantId: "ws-a", companyId: "a", userId: "usuario-1" };
const KEY = "pessoas:novo";

function legacy(values: Record<string, unknown>): void {
  localStorage.setItem(buildDraftKey(scope, KEY), JSON.stringify({ version: 1, savedAt: Date.now(), values }));
}

function stored(): Record<string, unknown> | null {
  const raw = localStorage.getItem(buildDraftKey(scope, KEY));
  return raw ? (JSON.parse(raw) as { values: Record<string, unknown> }).values : null;
}

describe("F2-FIX17: rascunho antigo com dado pessoal é saneado ao carregar", () => {
  beforeEach(() => localStorage.clear());

  it("loadDraft com a lista fechada devolve só o permitido e regrava o storage sem o resto", () => {
    legacy({ kind: "pf", roles: ["customer"], name: "Maria Sintética", email: "maria@exemplo.test", addresses: [{ street: "Rua A" }], senha: "x" });
    const draft = loadDraft<Record<string, unknown>>(scope, KEY, { savedFields: ["kind", "roles"] });
    expect(draft?.values).toEqual({ kind: "pf", roles: ["customer"] });
    expect(stored()).toEqual({ kind: "pf", roles: ["customer"] });
  });

  it("sem nada permitido no rascunho antigo, ele é apagado", () => {
    legacy({ name: "Maria Sintética", email: "maria@exemplo.test" });
    expect(loadDraft(scope, KEY, { savedFields: ["kind"] })).toBeNull();
    expect(localStorage.getItem(buildDraftKey(scope, KEY))).toBeNull();
  });

  it("sem lista fechada, campo proibido (senha, token) gravado por versão antiga também sai ao carregar", () => {
    legacy({ nome: "Ana", senha: "segredo", observacao: "x" });
    expect(loadDraft(scope, KEY, { sensitiveFields: ["observacao"] })?.values).toEqual({ nome: "Ana" });
    expect(stored()).toEqual({ nome: "Ana" });
  });

  it("useDraftForm com savedFields: o formulário não recebe o nome/e-mail do rascunho antigo e o storage fica limpo", () => {
    legacy({ kind: "pj", name: "Maria Sintética", email: "maria@exemplo.test" });
    render(<TenantWrapper><PessoaForm /></TenantWrapper>);
    expect(screen.getByTestId("tipo")).toHaveTextContent("pj");
    expect(screen.getByLabelText("Nome")).toHaveValue("");
    expect(screen.getByLabelText("E-mail")).toHaveValue("");
    expect(stored()).toEqual({ kind: "pj" });
  });
});

interface PessoaValues {
  kind: string;
  name: string;
  email: string;
}

function PessoaForm() {
  const form = useDraftForm<PessoaValues>({ formKey: KEY, initial: { kind: "pf", name: "", email: "" }, savedFields: ["kind"] });
  return (
    <div>
      <span data-testid="tipo">{form.values.kind}</span>
      <label>
        Nome
        <input value={form.values.name} readOnly />
      </label>
      <label>
        E-mail
        <input value={form.values.email} readOnly />
      </label>
    </div>
  );
}

const TENANT_A = {
  company: { id: "a", name: "Empresa a", slug: "a", plan: "free", branding: { brandName: "DZ23", accent: "#000" }, createdAt: "" },
  workspace: { id: "ws-a", companyId: "a", name: "ws", slug: "ws" },
  membership: { id: "m-a", userId: "usuario-1", companyId: "a", workspaceId: "ws-a", role: "owner" },
} as Tenant;

function TenantWrapper({ children }: { children: ReactNode }) {
  const value = useMemo<TenantContextValue>(() => ({ tenant: TENANT_A, tenants: [TENANT_A], switchTenant: async () => undefined }), []);
  return <TenantContext.Provider value={value}>{children}</TenantContext.Provider>;
}
