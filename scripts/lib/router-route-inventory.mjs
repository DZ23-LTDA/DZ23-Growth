import { readFileSync } from "node:fs";

const MARKETING_PATHS = new Set(["/", "/precos", "/privacidade", "/termos", "/excluir-conta"]);

// Dynamic routes stay tied to their router template, while the production
// auditor navigates to deterministic values which cannot create data, send a
// message, start OAuth, or charge an account. A new dynamic route is therefore
// fail-closed until it receives an explicit fixture here.
const SAFE_DYNAMIC_ROUTE_FIXTURES = new Map([
  [
    "/dashboard/configuracoes/integracoes/:provider",
    "/dashboard/configuracoes/integracoes/resend",
  ],
]);

const MODULE_REGISTRY_PATH = "src/app/modules/registry.ts";
/** ADM-SEP: o Admin Master tem domínio próprio; as rotas dele vêm da raiz do admin, não do router comum. */
const ADMIN_MASTER_ROOT_PATH = "src/app/AdminMasterRoot.tsx";

export function readRouterRouteInventory(routerPath = "src/app/router.tsx") {
  return deriveRouterRouteInventory(readFileSync(routerPath, "utf8"));
}

/**
 * F1-A1: as rotas do app de empresa passam a nascer do registro único de módulos
 * (`buildModuleRoutes(MODULE_REGISTRY)`), então os caminhos canônicos delas moram em
 * `src/app/modules/registry.ts`, não no texto do router. Quando o router chama o
 * gerador, o inventário lê também o registro.
 */
export function deriveRouterRouteInventory(source, registrySource, adminRootSource) {
  const routerStart = source.indexOf("export const router = createBrowserRouter([");
  if (routerStart < 0) throw new Error("Unable to find the browser router declaration");
  const routerSource = source.slice(routerStart);
  const routes = [];

  for (const match of routerSource.matchAll(/publicRoute\(\s*"(?<path>[^"]+)"/gu)) {
    addRoute(routes, match.groups.path, MARKETING_PATHS.has(match.groups.path) ? "marketing" : "public-app", "publicRoute");
  }
  for (const match of routerSource.matchAll(/authenticatedStandaloneRoute\(\s*"(?<path>[^"]+)"/gu)) {
    addRoute(routes, match.groups.path, "authenticated", "authenticatedStandaloneRoute");
  }
  for (const match of routerSource.matchAll(/migratedProtectedRoute\(\s*"[^"]+"\s*,\s*"(?<path>[^"]+)"/gu)) {
    addRoute(routes, match.groups.path, "authenticated", "migratedProtectedRoute");
  }
  for (const match of routerSource.matchAll(/protectedRoute\(\s*"(?<path>[^"]+)"/gu)) {
    addRoute(routes, match.groups.path, "authenticated", "protectedRoute");
  }
  for (const match of routerSource.matchAll(/guard\(\s*"(?<path>[^"]+)"/gu)) {
    addRoute(routes, match.groups.path, "authenticated", "guard");
  }
  if (/buildModuleRoutes\(/u.test(routerSource)) {
    const registry = registrySource ?? readFileSync(MODULE_REGISTRY_PATH, "utf8");
    for (const match of registry.matchAll(/\bpath:\s*"(?<path>\/dashboard[^"]*)"/gu)) {
      addRoute(routes, match.groups.path, "authenticated", "moduleRegistry");
    }
  }

  // ADM-SEP: escopo "admin" = telas do host do Admin Master (adm.dz23.com.br), na raiz do domínio.
  const adminRoot = adminRootSource ?? readFileSync(ADMIN_MASTER_ROOT_PATH, "utf8");
  for (const match of extractAdminShellChildren(adminRoot).matchAll(/\{\s*path:\s*"(?<path>[^"]+)"/gu)) {
    addRoute(routes, match.groups.path, "admin", "admin-master-root");
  }

  const unique = new Map();
  for (const route of routes) unique.set(`${route.scope}:${route.path}`, route);
  return [...unique.values()].sort(compareRoutes);
}

function extractAdminShellChildren(source) {
  const shell = source.indexOf("<AdminMasterPlatformShell />");
  const start = source.indexOf("children: [", shell);
  const end = source.indexOf("],", start);
  if (shell < 0 || start < 0 || end < 0) throw new Error("Unable to find the Admin Master route block");
  return source.slice(start, end);
}

function addRoute(routes, rawPath, scope, declaredBy) {
  const path = normalizePath(rawPath);
  if (path === "/*" || path.includes("*")) return;
  const dynamicParameters = [...path.matchAll(/:(?<name>[A-Za-z0-9_]+)/gu)].map((match) => match.groups.name);
  const auditPath = SAFE_DYNAMIC_ROUTE_FIXTURES.get(path);
  routes.push({
    path,
    scope,
    declaredBy,
    auditable: dynamicParameters.length === 0 || auditPath !== undefined,
    ...(auditPath ? { auditPath } : {}),
    ...(dynamicParameters.length > 0 && !auditPath ? {
      skipReason: `route parameters require a safe fixture: ${dynamicParameters.join(", ")}`,
    } : {}),
  });
}

function normalizePath(path) {
  return `/${path}`.replace(/\/{2,}/gu, "/");
}

function compareRoutes(left, right) {
  const scopeOrder = { marketing: 0, "public-app": 1, authenticated: 2, admin: 3 };
  return scopeOrder[left.scope] - scopeOrder[right.scope] || left.path.localeCompare(right.path);
}
