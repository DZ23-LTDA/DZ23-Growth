/**
 * ADM-SEP: caminho, no host do Admin Master, equivalente a um endereço antigo do app comum
 * (`/dashboard/administracao/*`, `/admin-master/*`, `/admin/*`). Sem dependência de React.
 */

/** Tradução dos endereços antigos do Admin Master (inglês) para as telas atuais. */
const ADMIN_MASTER_LEGACY_SEGMENTS: Readonly<Record<string, string>> = {
  overview: "visao-geral", tenants: "organizacoes", companies: "empresas", users: "usuarios",
  plans: "planos", billing: "cobranca", integrations: "integracoes", "api-keys": "chaves-api",
  webhooks: "avisos-automaticos", services: "servicos", audit: "auditoria", logs: "registros",
  health: "saude", sofia: "sofia", storage: "arquivos", "ai-memory": "memoria-ia",
  automation: "automacao", security: "seguranca", settings: "configuracoes",
};

/** Tradução da antiga área `/admin/*` ("Super Admin DZ23"). */
const PLATFORM_ADMIN_LEGACY_SEGMENTS: Readonly<Record<string, string>> = {
  tenants: "organizacoes", users: "usuarios", plans: "planos", billing: "cobranca",
  marketplace: "integracoes", templates: "configuracoes", flags: "automacao", logs: "registros",
  audit: "auditoria", monitoring: "saude", providers: "servicos", health: "saude",
};

const HOME = "/visao-geral";

function firstSegment(rest: string): string {
  return rest.replace(/^\/+/u, "").split("/")[0] ?? "";
}

/** Caminho no host do admin equivalente a um endereço antigo do app comum. */
export function adminMasterPathFor(pathname: string): string {
  const canonical = pathname.match(/^\/dashboard\/administracao(?<rest>\/.*)?$/u);
  if (canonical) {
    const rest = (canonical.groups?.rest ?? "").replace(/\/+$/u, "");
    return rest ? rest : HOME;
  }
  const legacyMaster = pathname.match(/^\/admin-master(?<rest>\/.*)?$/u);
  if (legacyMaster) {
    const translated = ADMIN_MASTER_LEGACY_SEGMENTS[firstSegment(legacyMaster.groups?.rest ?? "")];
    return translated ? `/${translated}` : HOME;
  }
  const legacyAdmin = pathname.match(/^\/admin(?<rest>\/.*)?$/u);
  if (legacyAdmin) {
    const translated = PLATFORM_ADMIN_LEGACY_SEGMENTS[firstSegment(legacyAdmin.groups?.rest ?? "")];
    return translated ? `/${translated}` : HOME;
  }
  return HOME;
}

/**
 * F3-FIX8: destino completo no host do admin — o caminho equivalente mais a consulta (`?…`) e a âncora (`#…`) do
 * endereço antigo, para o link profundo não se perder na troca de host. Só entra consulta que começa com `?` e
 * âncora que começa com `#` (o que vier de `useLocation()`/`window.location`).
 */
export function adminMasterTargetFor(location: { pathname: string; search?: string; hash?: string }): string {
  const search = location.search?.startsWith("?") ? location.search : "";
  const hash = location.hash?.startsWith("#") ? location.hash : "";
  return `${adminMasterPathFor(location.pathname)}${search}${hash}`;
}
