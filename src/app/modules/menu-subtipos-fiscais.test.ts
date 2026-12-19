import { describe, expect, it } from "vitest";
import { BRANCH_SUBTYPES, BUSINESS_BRANCHES } from "../../../backend/shared/src/business-branch";
import { BRANCH_PROFILES, resolveBranchProfile, splitMenu } from "./branch-profiles";
import { MODULE_REGISTRY, menuEntries } from "./registry";

/**
 * F4-M7 (REQ-F4-115, DEC-63): os subtipos fiscais novos (transporte de carga, transporte de passageiros, telecom e gás
 * canalizado) decidem só quais abas de modelos aparecem DENTRO de "Notas fiscais". Nenhum deles cria item de menu nem
 * muda o menu do ramo: o menu depende só do ramo.
 */
const NEW_SUBTYPES = ["transporte_carga", "transporte_passageiros", "telecom", "gas_canalizado"] as const;

/** Escrito à mão: mudar o registro sem mudar esta lista deve falhar (nenhum item novo por causa dos subtipos). */
const REGISTRY_IDS = [
  "inicio", "atendimento", "tarefas", "agenda", "clientes", "vendas", "funil", "produtos", "comissoes", "estoque", "caixa", "compras",
  "fornecedores", "ordens-servico", "documentos", "contratos", "financeiro", "bancos", "conciliacao", "cobrancas", "fluxo-dre", "pagamentos", "notas",
  "relatorios", "sofia", "aprovacoes", "configuracoes",
];

describe("subtipos fiscais não criam item de menu (F4-M7)", () => {
  it("o registro de módulos tem os mesmos itens de antes e um único 'Notas fiscais'", () => {
    expect(MODULE_REGISTRY.map((entry) => entry.id)).toEqual(REGISTRY_IDS);
    expect(menuEntries().filter((entry) => entry.label === "Notas fiscais")).toHaveLength(1);
  });

  it("nenhum item de menu fala de CT-e, MDF-e, NFCom, NFGas, DC-e, transporte, telecom ou gás", () => {
    const text = MODULE_REGISTRY.map((entry) => `${entry.id} ${entry.label} ${entry.path}`).join(" ").toLowerCase();
    for (const word of ["cte", "ct-e", "mdfe", "mdf-e", "nfcom", "nfgas", "dce", "dc-e", "transporte", "telecom", "gas", "gás"]) {
      expect(text, word).not.toContain(word);
    }
  });

  it("o perfil do ramo depende só do ramo: resolveBranchProfile recebe um argumento e devolve o perfil do ramo", () => {
    expect(resolveBranchProfile.length).toBe(1);
    for (const branch of BUSINESS_BRANCHES) {
      expect(resolveBranchProfile(branch)).toBe(BRANCH_PROFILES[branch]);
    }
  });

  it("cada subtipo novo pertence a um ramo e o menu desse ramo é o mesmo de qualquer subtipo dele", () => {
    for (const subtype of NEW_SUBTYPES) {
      const branch = BUSINESS_BRANCHES.find((name) => (BRANCH_SUBTYPES[name] as readonly string[]).includes(subtype));
      expect(branch, subtype).toBeDefined();
      const profile = resolveBranchProfile(branch);
      expect(profile.menuOrder).toHaveLength(menuEntries().length);
      expect(new Set(profile.menuOrder)).toEqual(new Set(menuEntries().map((entry) => entry.id)));
      const { main, more } = splitMenu(menuEntries(), profile, []);
      expect(main.length + more.length).toBe(menuEntries().length);
      expect(main.some((item) => item.entry.id === "notas"), `${branch}: Notas fiscais no menu principal`).toBe(true);
    }
  });
});
