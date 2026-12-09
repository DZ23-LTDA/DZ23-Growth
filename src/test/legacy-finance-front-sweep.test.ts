import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

import { REST_RESOURCES, RestProvider } from "@/services/providers/RestProvider";
import { REST_SCHEMAS } from "@/services/rest-contracts";

/**
 * F3-C6 — corte do financeiro antigo no front.
 *
 * O financeiro antigo (`/api/finance`, `/api/finance-categories`, `/api/finance-cost-centers`, JSON genérico em
 * `workspace_records`) responde 410 depois da C5. Contas a receber e a pagar, categorias e centros de custo vêm do
 * domínio novo (`/api/finance/titles`, `/categories`, `/cost-centers`, ...; telas em `src/features/finance*`).
 * Nenhum código de produção pode voltar a falar com as rotas antigas nem importar a loja, o serviço e a gaveta antigos.
 */

const ROOT = join(__dirname, "..");

function productionFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name === "test" && dir === ROOT) continue;
      if (name === "__tests__" || name === "mocks") continue;
      productionFiles(path, out);
      continue;
    }
    if (!/\.(ts|tsx)$/.test(name)) continue;
    if (/\.(test|spec)\.(ts|tsx)$/.test(name) || name.endsWith(".d.ts")) continue;
    out.push(path);
  }
  return out;
}

const FILES = productionFiles(ROOT).map((path) => ({
  file: relative(join(ROOT, ".."), path).split(sep).join("/"),
  source: readFileSync(path, "utf8"),
}));

function offenders(pattern: RegExp, skip: readonly string[] = []): string[] {
  return FILES.flatMap(({ file, source }) =>
    skip.includes(file)
      ? []
      : source.split(/\r?\n/).flatMap((line, index) => (pattern.test(line) ? [`${file}:${index + 1}: ${line.trim()}`] : [])),
  );
}

const OLD_RESOURCES = ["finance", "finance-categories", "finance-cost-centers"] as const;

describe("F3-C6: o front não fala mais com o financeiro antigo", () => {
  it("varre os arquivos de produção de src", () => {
    expect(FILES.length).toBeGreaterThan(100);
  });

  it("nenhum import da loja antiga (useFinanceStore, stores/financeStore)", () => {
    expect(offenders(/\buseFinanceStore\b|stores\/financeStore/)).toEqual([]);
  });

  it("nenhum import nem uso do serviço antigo (financeService, services/finance.service)", () => {
    expect(offenders(/\bfinanceService\b|services\/finance\.service|from\s+["']\.\/finance\.service["']/)).toEqual([]);
  });

  it("nenhum import da gaveta antiga (InvoiceDetailsDrawer, components/finance/)", () => {
    expect(offenders(/\bInvoiceDetailsDrawer\b|components\/finance\//)).toEqual([]);
  });

  it("nenhum arquivo chama /api/finance-categories, /api/finance-cost-centers nem /api/finance sem subcaminho novo", () => {
    const route = /\/api\/(?:finance-categories|finance-cost-centers|finance(?![\w/-]))/;
    expect(offenders(route)).toEqual([]);
    // O mesmo caminho montado por pedaços: `/api/${resource}` com o nome antigo no argumento.
    expect(offenders(/api\.(?:get|post|put|patch|delete)\([^)]*\$\{resource\}/)).toEqual([]);
  });

  it("o provedor REST não monta serviço para o recurso antigo", () => {
    const resources = Object.values(REST_RESOURCES) as string[];
    for (const old of OLD_RESOURCES) expect(resources, old).not.toContain(old);
    expect(Object.keys(RestProvider)).not.toContain("finance");
    expect(Object.keys(REST_SCHEMAS)).not.toContain("finance");
    expect(offenders(/createRestCrudService[^)]*resource:\s*["']finance(?:-categories|-cost-centers)?["']/)).toEqual([]);
  });

  it("nenhum nome de recurso antigo como texto solto (o espelho do backend e o relatório do legado são as exceções)", () => {
    const names = /["'`]finance-(?:categories|cost-centers)["'`]/;
    // `rest-contracts.ts` espelha `workspaceRecordResources` do backend (conferido por workspace-resources-mirror.test.ts);
    // `LegacyFinanceReport.tsx` só rotula o que o servidor lista como não migrado.
    expect(offenders(names, ["src/services/rest-contracts.ts", "src/features/finance-settings/LegacyFinanceReport.tsx"])).toEqual([]);
  });

  it("o gancho useFinanceHooks (CRUD genérico do recurso antigo) e as chaves de cache antigas saíram", () => {
    expect(offenders(/\buseFinanceHooks\b|\buseCreateFinanceItem\b|\buseUpdateFinanceItem\b|\buseDeleteFinanceItem\b|\buseSetInvoiceStatus\b|\buseSendCharge\b/)).toEqual([]);
  });
});
