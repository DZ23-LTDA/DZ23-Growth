import type { BrowserContext, Route } from "@playwright/test";
import { PRESET_PROFILES } from "../../backend/api/src/access-control/presets";
import { WORKSPACE_ACCESS_RESOURCE_MAP } from "../../backend/api/src/access-control/workspace-resource-map";
import type { AccessResource } from "../../backend/shared/src/access-control";
import type { Persona } from "./seller-session";

/**
 * F1-FIX9/F1-FIX12 — a API simulada responde onde e como o servidor de verdade responderia para o
 * perfil pronto da persona (só GET; o dono vê tudo; registrado por último, atende antes da
 * simulação base).
 *
 * F1-FIX12 item 5: o FIX9 só pegava `/api/<recurso>` (um nível) e negava prefixos inteiros
 * (`/api/pos/*`, `/api/inbox/*`) que o servidor NÃO nega. Agora segue as rotas do servidor:
 *   - 403 em `/api/<recurso de registro>` e no detalhe `/api/<recurso>/<id>` (handlers de
 *     workspace-records: `workspaceListAccess`/`requireWorkspaceAccess`, mapa
 *     `WORKSPACE_ACCESS_RESOURCE_MAP`; financeiro vale com a receber OU a pagar);
 *   - `/api/modules` (lista) é de todo membro ativo (F1-FIX11): não é negada; o detalhe
 *     `/api/modules/<id>` exige `settings`;
 *   - `/api/companies` e `/api/users` têm handlers próprios, sem perfil de acesso: não são negados;
 *   - 403 em `/api/access/profiles…` sem `users.edit` (access-profiles.handlers);
 *   - lista VAZIA (200, não 403) onde o servidor esvazia: `/api/pos/sales` e
 *     `/api/pos/cash-movements` sem ver todo o PDV (`canViewAllOf('pos')`), e
 *     `/api/developer/api-keys|webhooks|logs` sem ver configurações;
 *   - `/api/inbox/*`, `/api/inventory/movements` e o resto de `/api/pos/*` não olham o perfil de
 *     acesso no servidor e passam para a simulação base.
 * Caminho com mais de um nível depois do recurso (`/api/finance/a/b`) não existe no servidor como
 * leitura de registro e também passa.
 */
type Decision = { kind: "deny" } | { kind: "empty" } | null;

const NOT_PROFILE_CHECKED = new Set(["companies", "users"]);
/** Rotas fixas sob o prefixo de um recurso de registro, sem perfil de acesso no servidor. */
const STATIC_ROUTES_WITHOUT_PROFILE = new Set(["/api/inventory/movements", "/api/whatsapp/channel-preference", "/api/whatsapp/status"]);

function grantsOf(persona: Persona, resource: AccessResource, action: "view" | "edit") {
  return PRESET_PROFILES[persona as Exclude<Persona, "dono">].grants.filter((grant) => grant.resource === resource && grant.actions.includes(action));
}

function can(persona: Persona, resource: AccessResource, action: "view" | "edit" = "view"): boolean {
  return persona === "dono" || grantsOf(persona, resource, action).length > 0;
}

/** `canViewAllOf` do servidor: `view` sem "só os seus". */
function seesAll(persona: Persona, resource: AccessResource): boolean {
  return persona === "dono" || grantsOf(persona, resource, "view").some((grant) => !grant.ownOnly);
}

function recordResources(resource: string): AccessResource[] | null {
  if (!Object.hasOwn(WORKSPACE_ACCESS_RESOURCE_MAP, resource)) return null;
  const target = WORKSPACE_ACCESS_RESOURCE_MAP[resource as keyof typeof WORKSPACE_ACCESS_RESOURCE_MAP];
  return target === "finance_by_direction" ? ["finance_receivables", "finance_payables"] : [target];
}

/** O que o servidor faria com o GET deste caminho para a persona. Exportado para o teste. */
export function accessDecision(persona: Persona, pathname: string): Decision {
  if (persona === "dono") return null;
  if (pathname === "/api/access/profiles" || pathname.startsWith("/api/access/profiles/")) {
    return can(persona, "users", "edit") ? null : { kind: "deny" };
  }
  if (pathname === "/api/pos/sales" || pathname === "/api/pos/cash-movements") {
    return seesAll(persona, "pos") ? null : { kind: "empty" };
  }
  if (pathname === "/api/developer/api-keys") return seesAll(persona, "settings") ? null : { kind: "empty" };
  if (pathname === "/api/developer/webhooks" || pathname === "/api/developer/logs") {
    return can(persona, "settings") ? null : { kind: "empty" };
  }
  if (STATIC_ROUTES_WITHOUT_PROFILE.has(pathname)) return null;
  const match = /^\/api\/([a-z-]+)(?:\/([^/]+))?$/u.exec(pathname);
  if (!match) return null;
  const [, resource, id] = match as unknown as [string, string, string | undefined];
  if (NOT_PROFILE_CHECKED.has(resource)) return null;
  if (resource === "modules" && id === undefined) return null;
  const resources = recordResources(resource);
  if (!resources) return null;
  return resources.some((item) => can(persona, item)) ? null : { kind: "deny" };
}

export async function routeAccessDenials(context: BrowserContext, apiUrl: string, persona: Persona): Promise<void> {
  if (persona === "dono") return;
  const origin = new URL(apiUrl).origin;
  await context.route(
    (url) => url.origin === origin && accessDecision(persona, url.pathname) !== null,
    async (route: Route) => {
      const request = route.request();
      if (request.method() !== "GET") return route.fallback();
      const decision = accessDecision(persona, new URL(request.url()).pathname);
      const headers = {
        "access-control-allow-origin": request.headers().origin ?? "*",
        "access-control-allow-credentials": "true",
      };
      if (decision?.kind === "empty") {
        return route.fulfill({ status: 200, contentType: "application/json", headers, body: JSON.stringify({ success: true, data: [], error: null }) });
      }
      return route.fulfill({
        status: 403,
        contentType: "application/json",
        headers,
        body: JSON.stringify({ success: false, data: null, error: { code: "ACCESS_ACTION_DENIED", message: "Você não tem permissão para ver isto." } }),
      });
    },
  );
}
