import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { INTEGRATION_PROVIDERS } from "@/services/integrations.service";
import { resolveIntegrationAvailability } from "@/services/integration-availability";
import { MODULES } from "@/stores/modulesStore";

type BackendModuleCatalog = {
  coreWorkspaceModuleIds: Set<string>;
  workspaceModuleDependencies: Readonly<Record<string, readonly string[]>>;
  workspaceModuleExternalRequirements: Readonly<Record<string, ReadonlyArray<{
    capability: string;
    providerIds: readonly string[];
    mode: "one-of" | "all";
  }>>>;
};

const {
  coreWorkspaceModuleIds,
  workspaceModuleDependencies,
  workspaceModuleExternalRequirements,
} = loadBackendModuleCatalog();

function loadBackendModuleCatalog(): BackendModuleCatalog {
  const source = readFileSync(
    resolve(process.cwd(), "backend/api/src/workspace-records/workspace-module-catalog.ts"),
    "utf8",
  );
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const loadedModule = { exports: {} as Record<string, unknown> };
  // O catálogo passou a derivar da matriz comercial única, então o módulo tem
  // uma dependência real. Este carregador avaliava o arquivo sem `require` e
  // quebrava no primeiro import; resolver a matriz do mesmo jeito mantém o
  // teste lendo o backend de verdade, em vez de uma cópia.
  const evaluate = new Function("exports", "module", "require", output) as (
    exports: Record<string, unknown>,
    module: { exports: Record<string, unknown> },
    require: (specifier: string) => unknown,
  ) => void;
  evaluate(loadedModule.exports, loadedModule, (specifier) => {
    if (specifier.includes("plan-matrix")) return transpileAndEvaluate("backend/shared/src/plan-matrix.ts");
    throw new Error(`Dependência inesperada no catálogo de módulos: ${specifier}`);
  });
  return loadedModule.exports as BackendModuleCatalog;
}

/**
 * Transpila e avalia um módulo TypeScript do backend. A matriz reexporta
 * arquivos vizinhos de `backend/shared/src` (ciclo de cobrança, versões
 * legais); só esses imports relativos são resolvidos, qualquer outro falha.
 */
function transpileAndEvaluate(relativePath: string): Record<string, unknown> {
  const source = readFileSync(resolve(process.cwd(), relativePath), "utf8");
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const loaded = { exports: {} as Record<string, unknown> };
  const evaluate = new Function("exports", "module", "require", output) as (
    exports: Record<string, unknown>,
    module: { exports: Record<string, unknown> },
    require: (specifier: string) => unknown,
  ) => void;
  const dir = relativePath.slice(0, relativePath.lastIndexOf("/"));
  evaluate(loaded.exports, loaded, (specifier) => {
    if (dir === "backend/shared/src" && /^\.\/[\w-]+\.js$/u.test(specifier)) {
      return transpileAndEvaluate(`${dir}/${specifier.slice(2).replace(/\.js$/u, ".ts")}`);
    }
    throw new Error(`Dependência inesperada em ${relativePath}: ${specifier}`);
  });
  return loaded.exports;
}

describe("module external capability requirements", () => {
  it("keeps backend core IDs and dependency rules identical to the Marketplace", () => {
    const frontendCoreIds = MODULES
      .filter((module) => module.isCore)
      .map((module) => module.id)
      .sort();
    expect([...coreWorkspaceModuleIds].sort()).toEqual(frontendCoreIds);

    const frontendDependencies = Object.fromEntries(
      MODULES
        .filter((module) => (module.dependencies?.length ?? 0) > 0)
        .map((module) => [module.id, [...(module.dependencies ?? [])].sort()]),
    );
    const backendDependencies = Object.fromEntries(
      Object.entries(workspaceModuleDependencies)
        .filter(([, dependencies]) => dependencies.length > 0)
        .map(([moduleId, dependencies]) => [moduleId, [...dependencies].sort()]),
    );

    expect(backendDependencies).toEqual(frontendDependencies);
  });

  it("keeps executable external requirements identical to the backend gate", () => {
    const availabilityByProvider = new Map(
      INTEGRATION_PROVIDERS.map((provider) => [provider.id, resolveIntegrationAvailability(provider)]),
    );
    const frontendRequirements = Object.fromEntries(
      MODULES
        .filter((module) => (module.externalRequirements?.length ?? 0) > 0)
        .map((module) => [
          module.id,
          (module.externalRequirements ?? []).map((requirement) => ({
            capability: requirement.capability,
            mode: requirement.mode,
            providerIds: requirement.providers
              .filter((provider) => {
                const availability = availabilityByProvider.get(provider.id);
                return availability === "operational" || availability === "managed";
              })
              .map((provider) => provider.id)
              .sort(),
          })),
        ]),
    );
    const backendRequirements = Object.fromEntries(
      Object.entries(workspaceModuleExternalRequirements).map(([moduleId, requirements]) => [
        moduleId,
        requirements.map((requirement) => ({
          capability: requirement.capability,
          mode: requirement.mode,
          providerIds: [...requirement.providerIds].sort(),
        })),
      ]),
    );

    expect(backendRequirements).toEqual(frontendRequirements);
  });

  it("declares every dependency as a real module", () => {
    const moduleIds = new Set(MODULES.map((module) => module.id));
    const dependencies = MODULES.flatMap((module) => (module.dependencies ?? []).map((dependency) => ({ moduleId: module.id, dependency })));

    for (const item of dependencies) {
      expect(moduleIds, `${item.moduleId} depends on missing ${item.dependency}`).toContain(item.dependency);
    }
    expect(MODULES.find((module) => module.id === "inbox")).toMatchObject({ isCore: true, status: "active" });
    expect(MODULES.find((module) => module.id === "sofia-ai")).toMatchObject({ isCore: true, status: "active" });
  });

  it("exposes only the ERP core catalogue, without vertical or removed modules", () => {
    const ids = MODULES.map((module) => module.id);
    expect(ids.filter((id) => id.startsWith("seg-"))).toEqual([]);
    expect(ids).toEqual([
      "crm", "contacts", "products", "tasks", "whatsapp", "inbox", "finance", "automations", "settings",
      "calendar", "inventory", "pos", "purchases", "documents", "contracts", "reports", "fiscal",
      "financial-docs", "api-dev",
      "sofia-ai", "knowledge-base", "agents",
    ]);
    expect(MODULES.map((module) => module.category).every((category) => category !== ("segment" as string))).toBe(true);
  });

  it("does not expose duplicate routes or cards without an operational destination", () => {
    const visible = MODULES.filter((module) => module.marketplaceVisible !== false);
    const routes = visible.map((module) => module.route).filter((route): route is string => Boolean(route));

    expect(new Set(routes).size).toBe(routes.length);
    expect(visible.every((module) => Boolean(module.route))).toBe(true);
    expect(visible.find((module) => module.id === "financial-docs")?.route).toBe("/documentos-financeiros");
  });

  it("declares every optional complement as a real non-core module", () => {
    const byId = new Map(MODULES.map((module) => [module.id, module]));
    for (const module of MODULES) {
      for (const complement of module.complements ?? []) {
        expect(byId.has(complement), `${module.id} complements missing ${complement}`).toBe(true);
        expect(byId.get(complement)?.isCore, `${module.id} redundantly complements core ${complement}`).not.toBe(true);
      }
    }
  });

  it("routes every declared provider to a real Integrador catalogue entry", () => {
    const providerIds = new Set(INTEGRATION_PROVIDERS.map((provider) => provider.id));
    const declared = MODULES.flatMap((module) =>
      (module.externalRequirements ?? []).flatMap((requirement) =>
        requirement.providers.map((provider) => ({ moduleId: module.id, providerId: provider.id })),
      ),
    );

    expect(declared.length).toBeGreaterThan(0);
    for (const item of declared) {
      expect(providerIds, `${item.moduleId} references ${item.providerId}`).toContain(item.providerId);
    }
  });

  it("does not declare an external capability that has no executable provider path", () => {
    const providers = new Map(INTEGRATION_PROVIDERS.map((provider) => [provider.id, provider]));

    for (const module of MODULES) {
      for (const requirement of module.externalRequirements ?? []) {
        const availability = requirement.providers.map((provider) => providers.get(provider.id)?.availability);
        if (requirement.mode === "all") {
          expect(
            availability.every((value) => value === undefined || value === "operational" || value === "managed"),
            `${module.id}/${requirement.capability} requires a provider without an executable adapter`,
          ).toBe(true);
        } else {
          expect(
            availability.some((value) => value === undefined || value === "operational" || value === "managed"),
            `${module.id}/${requirement.capability} has no executable provider option`,
          ).toBe(true);
        }
      }
    }
  });

  it("requires Focus NFe as the only fiscal issuance provider", () => {
    const fiscal = MODULES.find((module) => module.id === "fiscal");
    const issuance = fiscal?.externalRequirements?.find(
      (requirement) => requirement.capability === "fiscal-issuance",
    );

    expect(issuance?.mode).toBe("all");
    expect(issuance?.providers.map((provider) => provider.id)).toEqual(["focus_nfe"]);
  });
});
