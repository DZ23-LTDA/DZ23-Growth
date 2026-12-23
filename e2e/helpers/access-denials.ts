import type { BrowserContext, Route } from "@playwright/test";
import { PRESET_PROFILES } from "../../backend/api/src/access-control/presets";
import { WORKSPACE_ACCESS_RESOURCE_MAP } from "../../backend/api/src/access-control/workspace-resource-map";
import type { AccessResource } from "../../backend/shared/src/access-control";
import { presetOf, type Persona as SessionPersona } from "./seller-session";

/** Persona da sessão do e2e ou qualquer perfil pronto (ex.: atendente, que não tem sessão própria). */
type Persona = SessionPersona | keyof typeof PRESET_PROFILES;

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
 *   - F1-FIX13: o servidor passou a negar (403) `/api/inbox/*` sem `inbox.view`,
 *     `/api/inventory/movements` sem `inventory.view`, `/api/pos/register/current` e
 *     `/api/pos/integration-outbox/status` sem `pos.view`, `/api/storage/documents` sem
 *     `documents.view` e `/api/fiscal/*` sem `fiscal.view`; a simulação nega igual. O resto de
 *     `/api/pos/*` e o estado do WhatsApp (`/api/whatsapp/status|channel-preference`) seguem sem
 *     perfil na leitura e passam para a simulação base.
 *   - F1-FIX14: o servidor passou a negar (403) `/api/automation/*` sem `settings.view`, o catálogo,
 *     as ferramentas, as operações e os limites dos agentes sem `sofia.view` e a agenda do Google
 *     sem `calendar.view`. `/api/operational-intelligence/*` NÃO nega: filtra item a item pelo
 *     perfil, então passa para a simulação base.
 * Caminho com mais de um nível depois do recurso (`/api/finance/a/b`) não existe no servidor como
 * leitura de registro e também passa.
 */
type Decision = { kind: "deny" } | { kind: "empty" } | null;

const NOT_PROFILE_CHECKED = new Set(["companies", "users"]);
/** Rotas fixas sob o prefixo de um recurso de registro, sem perfil de acesso no servidor. */
const STATIC_ROUTES_WITHOUT_PROFILE = new Set(["/api/whatsapp/channel-preference", "/api/whatsapp/status"]);

/** F1-FIX13: leituras fora dos registros de workspace que o servidor nega sem `view` no recurso. */
function businessRouteResource(pathname: string): AccessResource | null {
  if (pathname === "/api/inbox" || pathname.startsWith("/api/inbox/")) return "inbox";
  if (pathname === "/api/inventory/movements") return "inventory";
  if (pathname === "/api/pos/register/current" || pathname === "/api/pos/integration-outbox/status") return "pos";
  if (pathname === "/api/storage/documents") return "documents";
  // F4-J3: notas RECEBIDAS são do recurso `fiscal_received` no servidor (route-inventory/f4-notas-recebidas.ts e
  // f4-sino-fiscal.ts); só a configuração da captura é `fiscal_setup`. Antes do genérico `/api/fiscal/*` → `fiscal`.
  if (pathname.startsWith("/api/fiscal/v2/received/settings/")) return "fiscal_setup";
  if (pathname === "/api/fiscal/v2/received" || pathname.startsWith("/api/fiscal/v2/received/")) return "fiscal_received";
  if (pathname.startsWith("/api/fiscal/")) return "fiscal";
  // F1-FIX14: automação é configuração; ler o catálogo, as ferramentas, as operações e os limites
  // dos agentes exige ver a Sofia; a agenda do Google é agenda.
  if (pathname.startsWith("/api/automation/")) return "settings";
  if (pathname === "/api/agent-tools/registry" || pathname === "/api/agent-tool-operations" || pathname === "/api/agent-tool-limits") return "sofia";
  if (/^\/api\/agents\/[^/]+\/tools$/u.test(pathname)) return "sofia";
  if (pathname === "/api/integrations/google/calendar/events") return "calendar";
  // F6-J1: toda rota de Relatórios exige ver Relatórios (só dono, administrador, financeiro, contador e quem só lê).
  if (pathname.startsWith("/api/reports/")) return "reports";
  return null;
}

function grantsOf(persona: Persona, resource: AccessResource, action: "view" | "edit") {
  const preset = persona === "financeiro_centro_custo" ? presetOf(persona) : persona;
  return PRESET_PROFILES[preset].grants.filter((grant) => grant.resource === resource && grant.actions.includes(action));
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
  // F3-C5: o financeiro antigo saiu do mapa (responde 410 a todos); o resto é um recurso só.
  return [target];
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
  // F4-J3: os alvos de "Buscar agora" exigem EDITAR as recebidas (quem manifesta), como o servidor.
  if (pathname === "/api/fiscal/v2/received/capture-targets") return can(persona, "fiscal_received", "edit") ? null : { kind: "deny" };
  const business = businessRouteResource(pathname);
  if (business) {
    if (!can(persona, business)) return { kind: "deny" };
    // Movimento de estoque não tem dono: com "só os seus", o servidor devolve lista vazia.
    if (business === "inventory" && !seesAll(persona, business)) return { kind: "empty" };
    // F4-A1: nota fiscal com "só os seus" (vendedor): o servidor filtra pelo autor da nota; nas
    // fixtures ninguém da persona emitiu, então a lista vem vazia e o detalhe de outra pessoa é negado.
    if (business === "fiscal" && !seesAll(persona, business)) {
      if (pathname === "/api/fiscal/documents") return { kind: "empty" };
      if (pathname.startsWith("/api/fiscal/documents/")) return { kind: "deny" };
    }
    return null;
  }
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
