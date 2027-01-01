import { useEffect } from "react";
import { useLocation } from "react-router";
import { ShieldCheck } from "lucide-react";

import { configuredAdminMasterHost } from "@/config/runtime";
import { adminMasterTargetFor } from "./admin-master-path";

/**
 * ADM-SEP (pedido da dona em 08/12/2026): o Admin Master fica em domínio separado
 * (adm.dz23.com.br, PLANO-MESTRE D12). O app comum não registra mais as telas da plataforma;
 * endereços antigos (`/dashboard/administracao/*`, `/admin-master/*`, `/admin/*`) caem aqui.
 *
 * - No build de produção, manda direto ao host do admin, no caminho equivalente.
 * - Em desenvolvimento, explica o endereço e deixa um link (não navega sozinho).
 *
 * Esta tela é pública e não pede nada ao servidor: esconder no front não é controle; quem
 * protege os dados da plataforma é a autorização do servidor, em qualquer host.
 */

/** Origem do Admin Master: em produção sempre https; em dev, o protocolo e a porta da página. */
function adminMasterOrigin(production: boolean): string {
  const host = configuredAdminMasterHost();
  if (production) return `https://${host}`;
  const { protocol, port } = window.location;
  return `${protocol}//${host}${port ? `:${port}` : ""}`;
}

function replaceLocation(url: string): void {
  window.location.replace(url);
}

export interface AdminMasterHostRedirectProps {
  /** Build de produção: navega sozinho para https://<host do admin>. Padrão: `import.meta.env.PROD`. */
  production?: boolean;
  /** Troca de página (testes injetam um espião). */
  navigateAway?: (url: string) => void;
}

export function AdminMasterHostRedirect({
  production = import.meta.env.PROD,
  navigateAway = replaceLocation,
}: AdminMasterHostRedirectProps = {}) {
  const { pathname, search, hash } = useLocation();
  const host = configuredAdminMasterHost();
  // Caminho equivalente + consulta + âncora (F3-FIX8: o helper puro monta e o teste cobre sem React).
  const url = `${adminMasterOrigin(production)}${adminMasterTargetFor({ pathname, search, hash })}`;

  useEffect(() => {
    document.title = "Admin Master — endereço próprio — DZ23";
    if (production) navigateAway(url);
  }, [production, navigateAway, url]);

  return (
    <main className="mx-auto flex min-h-[70vh] max-w-2xl flex-col items-center justify-center gap-6 px-4 py-16 text-center">
      <div className="rounded-full bg-muted p-4 text-muted-foreground ring-1 ring-border">
        <ShieldCheck className="h-8 w-8" aria-hidden="true" />
      </div>
      <div className="space-y-2">
        <h1 className="text-2xl font-semibold tracking-tight">O Admin Master tem endereço próprio</h1>
        <p className="mx-auto max-w-md text-sm text-muted-foreground">
          O painel do Dono da Plataforma DZ23 não fica dentro do app das empresas. Ele abre só no
          endereço <strong className="text-foreground">{host}</strong>, com login próprio.
        </p>
      </div>
      <a
        href={url}
        className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:bg-primary-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        Abrir {host}
      </a>
    </main>
  );
}
