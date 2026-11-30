import { Navigate, useLocation } from "react-router";

const ADMIN_PATH_TRANSLATIONS: Record<string, string> = {
  overview: "visao-geral", tenants: "organizacoes", companies: "empresas", users: "usuarios",
  plans: "planos", billing: "cobranca", integrations: "integracoes", "api-keys": "chaves-api",
  webhooks: "avisos-automaticos", services: "servicos", audit: "auditoria", logs: "registros",
  health: "saude", sofia: "sofia", storage: "arquivos", "ai-memory": "memoria-ia",
  automation: "automacao", security: "seguranca", settings: "configuracoes",
};

const PLATFORM_ADMIN_PATH_TRANSLATIONS: Record<string, string> = {
  tenants: "organizacoes",
  users: "usuarios",
  plans: "planos",
  billing: "cobranca",
  marketplace: "integracoes",
  templates: "configuracoes",
  flags: "automacao",
  logs: "registros",
  audit: "auditoria",
  monitoring: "saude",
  providers: "servicos",
  health: "saude",
};

export function LegacyPathRedirect({ from, to }: { from: string; to: string }) {
  const location = useLocation();
  const suffix = location.pathname.startsWith(from) ? location.pathname.slice(from.length) : "";
  return <Navigate to={`${to}${suffix}${location.search}${location.hash}`} replace />;
}

export function LegacyAdminRedirect() {
  const location = useLocation();
  const legacySegment = location.pathname.slice("/admin-master/".length).split("/")[0];
  const translated = ADMIN_PATH_TRANSLATIONS[legacySegment] ?? "visao-geral";
  return <Navigate to={`/dashboard/administracao/${translated}${location.search}${location.hash}`} replace />;
}

export function LegacyPlatformAdminRedirect() {
  const location = useLocation();
  const legacySegment = location.pathname.slice("/admin".length).replace(/^\//u, "").split("/")[0];
  const translated = PLATFORM_ADMIN_PATH_TRANSLATIONS[legacySegment] ?? "visao-geral";
  return <Navigate to={`/dashboard/administracao/${translated}${location.search}${location.hash}`} replace />;
}
