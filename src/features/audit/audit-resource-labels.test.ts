/// <reference types="node" />
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { workspaceRecordResources } from "../../../backend/api/src/workspace-records/workspace-records.types";

import { AUDIT_RESOURCE_LABELS, actionLabel, resourceLabel } from "./audit-format";

/**
 * FIX-J2 (J2-D6): a coluna "Área" da auditoria mostrava `report_exports`. Este teste lê o CÓDIGO do servidor e junta toda área que ele
 * escreve (`resource: '...'`, os dois lados de `x ? 'a' : 'b'` e as constantes `...RESOURCE = '...'`), mais os cadastros. Área nova sem
 * nome em `audit-format.ts` reprova aqui.
 */
const SERVER = resolve(process.cwd(), "backend/api/src");
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
  .flatMap((entry) => (entry.isDirectory() ? files(join(dir, entry.name)) : entry.name.endsWith(".ts") ? [join(dir, entry.name)] : []));

/** Têm o mesmo nome de campo no código, mas não são área da trilha: o destino da credencial (api, mcp) e o tipo do aviso da loja (pedido). */
const NOT_AN_AREA = ["api", "mcp", "pedido"];

function serverResources(): string[] {
  const found = new Set<string>(workspaceRecordResources);
  for (const file of files(SERVER)) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(/\bresource\??:\s*(?:[^,;\n]*\?\s*)?'([\w-]+)'(?:\s*:\s*'([\w-]+)')?/gu)) {
      for (const name of [match[1], match[2]]) if (name) found.add(name);
    }
    for (const match of text.matchAll(/\bconst \w*RESOURCE\w*\s*(?::[^=\n]+)?=\s*'([\w-]+)'/gu)) if (match[1]) found.add(match[1]);
  }
  return [...found].sort();
}

function reportActions(): string[] {
  const found = new Set<string>();
  for (const file of files(join(SERVER, "reports"))) {
    for (const match of readFileSync(file, "utf8").matchAll(/'(reports\.(?:definition|delivery|export|reconciliation|schedule|view)\.[a-z_]+)'/gu)) if (match[1]) found.add(match[1]);
  }
  // Ações montadas (`reports.schedule.${change.action}` e `reports.delivery.${action}`): o final sai destas linhas.
  const schedule = readFileSync(join(SERVER, "reports/schedules/schedule.service.ts"), "utf8");
  for (const match of schedule.matchAll(/kind: '\w+', action: '(\w+)'/gu)) found.add(`reports.schedule.${match[1]}`);
  const delivery = readFileSync(join(SERVER, "reports/schedules/delivery.job.ts"), "utf8");
  for (const match of (/const names = \{.*\} as const/u.exec(delivery)?.[0] ?? "").matchAll(/\['(\w+)'/gu)) found.add(`reports.delivery.${match[1]}`);
  return [...found].sort();
}

describe("J2-D6: áreas e ações da auditoria em português", () => {
  const resources = serverResources();

  it("a leitura do código acha as áreas conhecidas (senão o teste passaria sem olhar nada)", () => {
    expect(resources.length).toBeGreaterThan(120);
    expect(resources).toEqual(expect.arrayContaining(["report_exports", "report_schedules", "fin_documents", "catalog_price_adjustments", "fiscal_settlement_link", "tasks"]));
  });

  it("toda área que o servidor escreve tem nome", () => {
    expect(resources.filter((resource) => resourceLabel(resource) === resource)).toEqual(NOT_AN_AREA);
  });

  it("trilha do financeiro antigo aparece com o nome da área de hoje, sem o nome antigo na tabela nem repetir a opção no filtro", () => {
    const old = resources.filter((resource) => resource.startsWith("finance-"));
    expect(old).toEqual(["finance-categories", "finance-cost-centers"]);
    expect(old.map(resourceLabel)).toEqual(["Categorias financeiras", "Centros de custo"]);
    expect(old.filter((resource) => Object.hasOwn(AUDIT_RESOURCE_LABELS, resource))).toEqual([]);
    expect(resourceLabel("fin_categories")).toBe("Categorias financeiras");
    expect(resourceLabel("fin_cost_centers")).toBe("Centros de custo");
    expect(resourceLabel("finance-desconhecido")).toBe("finance-desconhecido");
  });

  it("nenhum nome é código: começa com maiúscula e não tem traço baixo", () => {
    expect(Object.entries(AUDIT_RESOURCE_LABELS).filter(([key, label]) => label === key || label.includes("_") || !/^\p{Lu}/u.test(label))).toEqual([]);
    expect(resourceLabel("report_exports")).toBe("Exportações de relatórios");
    expect(resourceLabel("report_schedules")).toBe("Envios agendados de relatórios");
    expect(resourceLabel("toString")).toBe("toString");
  });

  it("toda ação dos relatórios tem nome", () => {
    const actions = reportActions();
    expect(actions).toEqual(expect.arrayContaining(["reports.export.created", "reports.schedule.suspended", "reports.schedule.authorized", "reports.delivery.uncertain", "reports.view.shared"]));
    expect(actions.filter((action) => actionLabel(action) === action)).toEqual([]);
  });
});
