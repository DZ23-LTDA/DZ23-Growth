import { isValidElement, type ReactElement, type ReactNode } from "react";
import type { RouteObject } from "react-router";
import { describe, expect, it } from "vitest";
import { ACCESS_RESOURCES } from "../../../backend/shared/src/access-control";
import { AccessGate } from "@/features/access/AccessGate";
import { CURRENT_PHASE, isAvailable } from "./types";
import { MODULE_REGISTRY, menuEntries } from "./registry";
import { buildModuleRoutes } from "./routes";

/** Rota de um item do registro, no formato filho do layout autenticado ("dashboard/vendas"). */
function routePathOf(path: string): string {
  return path.replace(/^\//u, "");
}

type GateProps = { resource?: string; action?: string; everyMember?: boolean; children?: ReactNode };

/** Procura, na árvore de elementos de uma rota, o `AccessGate` que a envolve (F1-C5). */
function findGate(node: ReactNode): GateProps | undefined {
  if (!isValidElement(node)) return undefined;
  const element = node as ReactElement<GateProps>;
  if (element.type === AccessGate) return element.props;
  const children = element.props.children;
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    const found = findGate(child);
    if (found) return found;
  }
  return undefined;
}

describe("registro único de módulos", () => {
  it("tem ids únicos", () => {
    const ids = MODULE_REGISTRY.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("tem caminhos únicos (sem a duplicata admin-health/admin-monitoring do A11)", () => {
    const paths = MODULE_REGISTRY.map((entry) => entry.path);
    expect(new Set(paths).size).toBe(paths.length);
  });

  it("publica só caminhos canônicos do app de empresa, fora do Admin Master", () => {
    for (const entry of MODULE_REGISTRY) {
      expect(entry.path === "/dashboard" || entry.path.startsWith("/dashboard/")).toBe(true);
      expect(entry.path.startsWith("/dashboard/administracao")).toBe(false);
    }
  });

  it("dá a todo item do menu uma rota gerada por buildModuleRoutes (links do menu, nível unidade)", () => {
    const routes = buildModuleRoutes(MODULE_REGISTRY);
    const routePaths = new Set(routes.map((route) => route.path));
    const missing = menuEntries().filter((entry) => !routePaths.has(routePathOf(entry.path)));
    expect(missing.map((entry) => entry.id)).toEqual([]);
    expect(menuEntries().length).toBeGreaterThan(0);
  });

  it("não tem requiredModule em nenhum item (D18: módulo ativo não esconde tela)", () => {
    for (const entry of MODULE_REGISTRY) {
      expect(entry).not.toHaveProperty("requiredModule");
    }
  });

  it("exige, em todo item, um recurso de acesso conhecido do servidor e a ação view", () => {
    for (const entry of MODULE_REGISTRY) {
      expect(ACCESS_RESOURCES).toContain(entry.access.resource);
      expect(entry.access.action).toBe("view");
    }
  });

  it("usa o recurso de acesso combinado para cada módulo", () => {
    const resources = Object.fromEntries(MODULE_REGISTRY.map((entry) => [entry.id, entry.access.resource]));
    expect(resources).toEqual({
      inicio: "reports",
      atendimento: "inbox",
      tarefas: "tasks",
      agenda: "calendar",
      clientes: "customers",
      vendas: "sales",
      produtos: "products",
      estoque: "inventory",
      caixa: "pos",
      compras: "purchases",
      financeiro: "finance_receivables",
      notas: "fiscal",
      documentos: "documents",
      contratos: "contracts",
      fornecedores: "suppliers",
      comissoes: "commissions",
      funil: "sales",
      relatorios: "reports",
      sofia: "sofia",
      aprovacoes: "sofia",
      configuracoes: "settings",
    });
  });

  it("compara fases pelo número, não pela string", () => {
    expect(CURRENT_PHASE).toBe("F1");
    expect(isAvailable("F1")).toBe(true);
    expect(isAvailable("F10")).toBe(false);
    expect(isAvailable("F2")).toBe(false);
  });

  it("deixa fora do menu e das rotas o que ainda não existe nesta fase", () => {
    const futureEntry = { ...MODULE_REGISTRY[1], id: "agenda" as const, path: "/dashboard/futuro", availableFrom: "F10" as const };
    const registry = [MODULE_REGISTRY[0], futureEntry];
    expect(menuEntries(registry).map((entry) => entry.path)).toEqual([MODULE_REGISTRY[0].path]);
    expect(buildModuleRoutes(registry).some((route) => route.path === "dashboard/futuro")).toBe(false);
  });

  it("guarda cada rota gerada pelo AccessGate com o recurso do servidor (F1-C5)", () => {
    const routes = buildModuleRoutes(MODULE_REGISTRY);
    // Módulo de fase futura (ex.: F2 antes da virada) ainda não gera rota; o teste acima cobre isso.
    for (const entry of MODULE_REGISTRY.filter((candidate) => isAvailable(candidate.availableFrom))) {
      const route = routes.find((candidate) => candidate.path === routePathOf(entry.path)) as RouteObject;
      expect(route.handle).toMatchObject({ moduleId: entry.id, access: entry.access });
      const gate = findGate(route.element);
      expect(gate, entry.id).toMatchObject({ resource: entry.access.resource, action: "view" });
      expect(Boolean(gate?.everyMember), entry.id).toBe(entry.access.everyMember === true);
      expect(route.errorElement).toBeTruthy();
    }
  });

  // F1-FIX4 item 3: Configurações abre para todo membro (Minha conta, Segurança/2FA, sessões,
  // preferências); as seções da empresa continuam pedindo settings.view DENTRO da tela.
  it("só o Início e Configurações são de todo membro; as demais telas pedem 'ver' no recurso", () => {
    const everyMember = MODULE_REGISTRY.filter((entry) => entry.access.everyMember).map((entry) => entry.id);
    expect(everyMember).toEqual(["inicio", "configuracoes"]);
    expect(MODULE_REGISTRY.find((entry) => entry.id === "configuracoes")?.access.resource).toBe("settings");
  });

  it("mantém os endereços antigos como redirecionamento para o caminho canônico", () => {
    const routes = buildModuleRoutes(MODULE_REGISTRY);
    const paths = routes.map((route) => route.path);
    expect(paths).toEqual(expect.arrayContaining(["crm", "contacts", "finance", "pos", "inventory", "sofia-approvals"]));
    expect(new Set(paths).size).toBe(paths.length);
  });

  it("carrega cada tela por um import sob demanda (um pedaço por rota)", () => {
    for (const entry of MODULE_REGISTRY) {
      expect(typeof entry.page).toBe("function");
    }
  });
});
