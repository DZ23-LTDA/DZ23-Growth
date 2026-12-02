import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

// O backend é a fonte da verdade da lista de recursos movidos na F2 (o mesmo arquivo que a I3 usa
// para responder 410). Só este teste importa o backend; o app do navegador não.
import { F2_MOVED_WORKSPACE_RESOURCES } from "../../backend/api/src/workspace-records/moved-resources";
import { REST_RESOURCES, RestProvider } from "@/services/providers/RestProvider";
import { REST_SCHEMAS } from "@/services/rest-contracts";

/**
 * F2-I4 — corte dos recursos antigos no front.
 *
 * Depois da I3 o servidor responde `410 RESOURCE_MOVED` para `/api/{contacts,products,deals,contracts,
 * pos-quotes,pos-commission-rules,pos-commissions}`. Nenhum código de produção do front pode chamar
 * essas rotas nem importar os serviços, ganchos e lojas que falavam com elas: cliente, produto,
 * oportunidade e contrato vêm de `/api/parties`, `/api/catalog/items`, `/api/crm/opportunities` e
 * `/api/sales/contracts`.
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

function offenders(pattern: RegExp): string[] {
  return FILES.flatMap(({ file, source }) =>
    source.split(/\r?\n/).flatMap((line, index) => (pattern.test(line) ? [`${file}:${index + 1}: ${line.trim()}`] : [])),
  );
}

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
const MOVED = F2_MOVED_WORKSPACE_RESOURCES.map(escape).join("|");

describe("F2-I4: o front não fala mais com os recursos antigos", () => {
  it("a lista de recursos movidos vem do backend e tem os 7 recursos da F2", () => {
    expect([...F2_MOVED_WORKSPACE_RESOURCES].sort()).toEqual(
      ["contacts", "contracts", "deals", "pos-commission-rules", "pos-commissions", "pos-quotes", "products"],
    );
    expect(FILES.length).toBeGreaterThan(100);
  });

  it("nenhum arquivo de produção chama /api/<recurso movido> nem /api/workspace-records/<recurso movido>", () => {
    const route = new RegExp(`/api/(?:workspace-records/)?(?:${MOVED})(?=$|[/?"'\`#\\s])`);
    expect(offenders(route)).toEqual([]);
  });

  it("o provedor REST não monta serviço para nenhum recurso movido", () => {
    const moved = new Set<string>(F2_MOVED_WORKSPACE_RESOURCES);
    expect(Object.values(REST_RESOURCES).filter((resource) => moved.has(resource as string))).toEqual([]);
    for (const key of ["contacts", "products", "crm", "contracts"]) {
      expect(Object.keys(RestProvider), key).not.toContain(key);
      expect(Object.keys(REST_SCHEMAS), key).not.toContain(key);
    }
    expect(offenders(new RegExp(`createRestCrudService[^)]*resource:\\s*["'](?:${MOVED})["']`))).toEqual([]);
  });

  it("nenhum import dos serviços, ganchos e lojas antigos", () => {
    const modules = /from\s+["']@\/(?:services\/(?:contacts|products|crm|contracts|pipeline)\.service|services\/hooks\/(?:useContacts|useProducts|usePipeline)|stores\/contractsStore)["']/;
    expect(offenders(modules)).toEqual([]);
  });

  it("nenhum uso de contactsService, productsService, crmService, contractsService, pipelineService ou useContractsStore", () => {
    const names = /\b(?:contactsService|productsService|crmService|contractsService|pipelineService|useContractsStore|useContractsHooks|useDealsHooks)\b/;
    expect(offenders(names)).toEqual([]);
  });

  it("nenhum gancho antigo de lista (useContacts, useProducts, useDeals, useContracts de @/services/hooks)", () => {
    const hooks = /\b(?:useContacts|useProducts|useDeals|useCreateContact|useUpdateContact|useCreateProduct|useUpdateProduct|useMoveDeal|useCreateDeal|useUpdateDeal)\s*\(/;
    expect(offenders(hooks)).toEqual([]);
    const legacyContracts = /import\s*\{[^}]*\buseContracts\b[^}]*\}\s*from\s*["']@\/services\/hooks["']/;
    expect(offenders(legacyContracts)).toEqual([]);
  });

  it("as telas antigas substituídas saem do código (Kanban antigo, contratos antigos, painéis sem uso)", () => {
    const gone = /\b(?:CrmKanbanPage|KanbanBoard|ContractDetailsDrawer|SmartCards|ActivityFeed|ClientFormDialog|OpportunityFormDialog|ProductFormDialog)\b/;
    expect(offenders(gone)).toEqual([]);
  });
});
