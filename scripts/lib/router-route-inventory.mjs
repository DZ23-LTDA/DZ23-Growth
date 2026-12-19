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
  // F4-I2: detalhe da nota fiscal. Um id que não existe só leitura: a tela mostra "nota não encontrada" e nada é criado nem enviado.
  [
    "/dashboard/fiscal/:id",
    "/dashboard/fiscal/00000000-0000-4000-8000-000000000000",
  ],
  // F5-E5 (junção da onda 7): detalhe da ordem de serviço. Id que não existe, só leitura: a tela diz "não encontrada".
  [
    "/dashboard/ordens-de-servico/:id",
    "/dashboard/ordens-de-servico/00000000-0000-4000-8000-000000000000",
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
  // F3-FIX7a: o bloco de filhos é lido com colchetes balanceados (filho com `children` próprio não corta a lista).
  const adminRoot = adminRootSource ?? readFileSync(ADMIN_MASTER_ROOT_PATH, "utf8");
  for (const path of collectChildPaths(extractAdminShellChildren(adminRoot), "")) {
    addRoute(routes, path, "admin", "admin-master-root");
  }

  const unique = new Map();
  for (const route of routes) unique.set(`${route.scope}:${route.path}`, route);
  return [...unique.values()].sort(compareRoutes);
}

/** O conteúdo (sem os colchetes) do `children: [...]` do shell do Admin Master. */
function extractAdminShellChildren(source) {
  const shell = source.indexOf("<AdminMasterPlatformShell />");
  const start = shell < 0 ? -1 : source.indexOf("children: [", shell);
  if (shell < 0 || start < 0) throw new Error("Unable to find the Admin Master route block");
  const open = source.indexOf("[", start);
  const close = matchingBracket(source, open);
  if (close < 0) throw new Error("Unable to find the end of the Admin Master route block");
  return source.slice(open + 1, close);
}

const CLOSERS = { "[": "]", "{": "}", "(": ")" };

/**
 * F3-FIX7a: índice do fechamento do `[`, `{` ou `(` em `openIndex`, contando aninhamento e pulando o que está
 * dentro de aspas, crase e comentários. -1 se não fechar.
 */
function matchingBracket(source, openIndex) {
  const stack = [];
  for (let index = openIndex; index < source.length; index += 1) {
    const char = source[index];
    if (char === '"' || char === "'" || char === "`") {
      index = skipString(source, index);
      continue;
    }
    if (char === "/" && source[index + 1] === "/") {
      const end = source.indexOf("\n", index);
      index = end < 0 ? source.length : end;
      continue;
    }
    if (char === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      index = end < 0 ? source.length : end + 1;
      continue;
    }
    if (CLOSERS[char]) stack.push(CLOSERS[char]);
    else if (char === "]" || char === "}" || char === ")") {
      if (stack.pop() !== char) return -1;
      if (stack.length === 0) return index;
    }
  }
  return -1;
}

function skipString(source, start) {
  const quote = source[start];
  for (let index = start + 1; index < source.length; index += 1) {
    if (source[index] === "\\") index += 1;
    else if (source[index] === quote) return index;
  }
  return source.length;
}

/** Os objetos `{ ... }` do primeiro nível de uma lista (sem os colchetes). */
function topLevelObjects(list) {
  const objects = [];
  for (let index = 0; index < list.length; index += 1) {
    const char = list[index];
    if (char === '"' || char === "'" || char === "`") {
      index = skipString(list, index);
      continue;
    }
    if (char === "{") {
      const close = matchingBracket(list, index);
      if (close < 0) throw new Error("Unbalanced route object in the Admin Master route block");
      objects.push(list.slice(index + 1, close));
      index = close;
    } else if (char === "[" || char === "(") {
      const close = matchingBracket(list, index);
      if (close < 0) throw new Error("Unbalanced list in the Admin Master route block");
      index = close;
    }
  }
  return objects;
}

/** O texto do objeto com tudo o que está aninhado (`{}`, `[]`, `()`) trocado por espaços: só o 1º nível. */
function firstLevel(body) {
  let out = "";
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (char === '"' || char === "'" || char === "`") {
      const end = skipString(body, index);
      out += body.slice(index, end + 1);
      index = end;
      continue;
    }
    if (CLOSERS[char]) {
      const close = matchingBracket(body, index);
      const end = close < 0 ? body.length - 1 : close;
      out += char + " ".repeat(Math.max(0, end - index - 1)) + (close < 0 ? "" : body[close]);
      index = end;
      continue;
    }
    out += char;
  }
  return out;
}

/**
 * F3-FIX7a: caminhos dos filhos (e netos, com o prefixo do pai) de uma lista de rotas. Rota com `index` ou sem
 * `path` não acrescenta caminho; os filhos dela herdam o prefixo.
 */
function collectChildPaths(list, prefix) {
  const paths = [];
  for (const body of topLevelObjects(list)) {
    const flat = firstLevel(body);
    const own = /(?:^|[,\s{])path:\s*"(?<path>[^"]+)"/u.exec(flat)?.groups?.path;
    const path = own === undefined ? prefix : `${prefix}/${own}`.replace(/\/{2,}/gu, "/");
    if (own !== undefined) paths.push(path);
    const children = /(?:^|[,\s{])children:\s*\[/u.exec(flat);
    if (children) {
      const open = children.index + children[0].length - 1;
      const close = matchingBracket(body, open);
      if (close < 0) throw new Error("Unbalanced children in the Admin Master route block");
      paths.push(...collectChildPaths(body.slice(open + 1, close), path));
    }
  }
  return paths;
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
