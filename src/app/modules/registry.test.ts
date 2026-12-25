import { isValidElement, type ReactElement, type ReactNode } from "react";
import type { RouteObject } from "react-router";
import { describe, expect, it } from "vitest";
import { ACCESS_RESOURCES } from "../../../backend/shared/src/access-control";
import { AccessGate } from "@/features/access/AccessGate";
import { LegacyPathRedirect } from "@/components/routing/LegacyRouteRedirects";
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
      bancos: "bank_accounts", // F3-I2
      conciliacao: "reconciliation", // F3-I3
      cobrancas: "charges", // F3-I4
      "fluxo-dre": "reports", // F3-I5
      pagamentos: "payment_batches", // F3-I6
      notas: "fiscal",
      documentos: "documents",
      contratos: "contracts",
      fornecedores: "suppliers",
      "ordens-servico": "service_orders", // F5-E5 (junção da onda 7)
      comissoes: "commissions",
      funil: "sales",
      relatorios: "reports",
      sofia: "sofia",
      aprovacoes: "sofia",
      configuracoes: "settings",
    });
  });

  it("compara fases pelo número, não pela string", () => {
    // F6-J1: virada para a F6 — os Relatórios ganham biblioteca, visões, exportações e envios nas abas (nenhum item novo no menu), e o sino passa a avisar de relatório.
    // F5-J1: virada de fase — compras, estoque, caixa, OS e agenda ganham destaque por ramo, os atalhos "Novo pedido de compra" e "Nova OS" e as quatro missões da F5.
    expect(CURRENT_PHASE).toBe("F6");
    expect(isAvailable("F1")).toBe(true);
    expect(isAvailable("F2")).toBe(true);
    expect(isAvailable("F3")).toBe(true);
    expect(isAvailable("F4")).toBe(true);
    expect(isAvailable("F5")).toBe(true);
    expect(isAvailable("F6")).toBe(true);
    expect(isAvailable("F7")).toBe(false);
    expect(isAvailable("F10")).toBe(false);
  });

  it("F2-J1: o menu tem Fornecedores, Funil e Comissões, cada um com rota guardada", () => {
    const ids = menuEntries().map((entry) => entry.id);
    expect(ids).toEqual(expect.arrayContaining(["fornecedores", "funil", "comissoes"]));
    const routePaths = new Set(buildModuleRoutes(MODULE_REGISTRY).map((route) => route.path));
    for (const path of ["dashboard/fornecedores", "dashboard/funil", "dashboard/comissoes"]) {
      expect(routePaths.has(path), path).toBe(true);
    }
  });

  it("F3-J1: menuEntries() inclui as cinco telas novas do financeiro, cada uma com rota guardada pelo recurso do servidor", () => {
    const expected = {
      bancos: ["/dashboard/bancos", "bank_accounts"],
      conciliacao: ["/dashboard/conciliacao", "reconciliation"],
      cobrancas: ["/dashboard/cobrancas", "charges"],
      "fluxo-dre": ["/dashboard/fluxo-e-dre", "reports"],
      pagamentos: ["/dashboard/pagamentos", "payment_batches"],
    } as const;
    const entries = menuEntries();
    const routes = buildModuleRoutes(MODULE_REGISTRY);
    for (const [id, [path, resource]] of Object.entries(expected)) {
      const entry = entries.find((candidate) => candidate.id === id);
      expect(entry, id).toBeDefined();
      expect(entry!.path).toBe(path);
      const route = routes.find((candidate) => candidate.path === routePathOf(path)) as RouteObject;
      expect(route, id).toBeDefined();
      expect(route.handle).toMatchObject({ moduleId: id, access: { resource, action: "view" } });
      expect(findGate(route.element), id).toMatchObject({ resource, action: "view" });
    }
  });

  it("F2-J1: Contratos sai do menu (mora na aba Contratos de Vendas), mas a rota antiga continua", () => {
    expect(menuEntries().map((entry) => entry.id)).not.toContain("contratos");
    const paths = buildModuleRoutes(MODULE_REGISTRY).map((route) => route.path);
    expect(paths).toContain("dashboard/contratos");
    expect(paths).toContain("contratos");
  });

  it("F2-J1: /crm, /crm-kanban e /dashboard/crm-kanban levam ao Funil", () => {
    const routes = buildModuleRoutes(MODULE_REGISTRY);
    for (const legacy of ["crm", "crm-kanban", "dashboard/crm-kanban"]) {
      const route = routes.find((candidate) => candidate.path === legacy);
      expect(route, legacy).toBeDefined();
      const element = route!.element as ReactElement<{ from: string; to: string }>;
      expect(element.type, legacy).toBe(LegacyPathRedirect);
      expect(element.props, legacy).toEqual({ from: `/${legacy}`, to: "/dashboard/funil" });
    }
    expect(MODULE_REGISTRY.find((entry) => entry.id === "vendas")?.legacyPaths ?? []).not.toContain("crm");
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

describe("F4-J2: Notas fiscais para quem só manifesta as recebidas", () => {
  it("o comprador (só notas recebidas) entra em Notas fiscais: a entrada aceita ver as emitidas OU as recebidas", () => {
    const notas = MODULE_REGISTRY.find((entry) => entry.id === "notas");
    expect(notas?.access).toMatchObject({ resource: "fiscal", action: "view", orResources: ["fiscal_received"] });
  });
});
