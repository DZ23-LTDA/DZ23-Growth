import { Navigate, useLocation } from "react-router";

/**
 * Endereços antigos do app comum que levam ao endereço novo, preservando sufixo, consulta e âncora.
 * ADM-SEP: os do Admin Master (`/admin-master/*`, `/admin/*`, `/dashboard/administracao/*`) não
 * moram aqui: eles saem do app comum para o host próprio (`AdminMasterHostRedirect`).
 */
export function LegacyPathRedirect({ from, to }: { from: string; to: string }) {
  const location = useLocation();
  const suffix = location.pathname.startsWith(from) ? location.pathname.slice(from.length) : "";
  return <Navigate to={`${to}${suffix}${location.search}${location.hash}`} replace />;
}
