import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { AccessGate } from "@/features/access/AccessGate";
import { buildModuleRoutes } from "@/app/modules/routes";

const routerSource = readFileSync(resolve(process.cwd(), "src/app/router.tsx"), "utf8");

function guardPermission(node: ReactNode): string | undefined {
  if (!isValidElement(node)) return undefined;
  const element = node as ReactElement<{ resource?: string; action?: string; children?: ReactNode }>;
  if (element.type === AccessGate) return `${element.props.resource}.${element.props.action ?? "view"}`;
  const children = element.props.children;
  for (const child of Array.isArray(children) ? children : [children]) {
    const found = guardPermission(child);
    if (found) return found;
  }
  return undefined;
}

describe("router workspace module contract", () => {
  // F1-A1 (D18): a rota não depende mais de módulo "instalado"; a barreira é a permissão
  // de visualização, aplicada a toda rota gerada pelo registro único. F1-C5: pelo AccessGate,
  // com o recurso que o servidor usa.
  it.each([
    ["dashboard/financeiro", "finance_receivables.view"],
    ["dashboard/estoque", "inventory.view"],
    ["dashboard/caixa", "pos.view"],
  ])("guards %s by permission before rendering its page", (path, permission) => {
    const route = buildModuleRoutes().find((candidate) => candidate.path === path);

    expect(route).toBeDefined();
    expect(guardPermission(route?.element)).toBe(permission);
  });

  it("não registra rotas de segmento nem de módulos que saíram do produto", () => {
    expect(routerSource).not.toMatch(/dashboard\/segmentos|dashboard\/credito|dashboard\/ordens-servico/);
  });
});
