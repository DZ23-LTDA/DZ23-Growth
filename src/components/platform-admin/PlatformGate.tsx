/**
 * Gate visual do Admin Master.
 *
 * Autorização (aceita QUALQUER das condições abaixo):
 *   - user.role === "platform_owner"
 *   - authStore.effectiveRole === "platform_owner"
 *   - permissions inclui "platform.admin" ou "platform.read"
 *
 * Nada de toggle público para elevar papel.
 */

import type { ReactNode } from "react";
import { ForbiddenState } from "@/components/common/states/ForbiddenState";
import { useInsideMainLandmark } from "@/components/layout/main-landmark-context";
import { AdminMasterMfaGate } from "@/components/platform-admin/AdminMasterMfaGate";
import { usePlatformOwnerAccess } from "@/components/platform-admin/usePlatformOwnerAccess";

/*
 * Para onde o "Voltar" leva quem não é `platform_owner`.
 *
 * O default do ForbiddenState é `/dashboard`. No domínio do Admin Master
 * (`adm.dz23.com.br`) essa rota NÃO existe: o app ali serve só
 * `/admin-master/*`. O `<Link to="/dashboard">` então não navega — medido em
 * produção: o clique em "Voltar" deixou a URL parada em
 * `adm.dz23.com.br/admin-master/overview`.
 *
 * Resultado: quem abre o Admin Master sem o papel via "Área restrita" e um
 * botão que não faz nada.
 *
 * Aqui a saída é o login do Core (app.dz23.com.br), onde a pessoa pode entrar
 * com a conta certa — em vez de ficar presa numa tela sem saída.
 */
const ADMIN_GATE_BACK_TO = "https://app.dz23.com.br/auth/login";

export function PlatformGate({ children }: { children: ReactNode }) {
  const allowed = usePlatformOwnerAccess();
  const insideMain = useInsideMainLandmark();
  if (!allowed) {
    const forbidden = (
      <ForbiddenState
        // F3-FIX7a: o texto diz a regra real (acima): papel de dono OU permissão administrativa/leitura da plataforma.
        title="Área restrita à administração da plataforma"
        description="Você não tem permissão para acessar o Admin Master. É preciso ter a permissão administrativa da plataforma DZ23."
        backTo={ADMIN_GATE_BACK_TO}
      />
    );
    // F0-E1: dentro do painel (AppShell) o <main> já existe; sozinho (host adm.*) o gate abre o dele.
    return insideMain ? forbidden : (
      <main id="main-content" tabIndex={-1}>
        {forbidden}
      </main>
    );
  }
  return <AdminMasterMfaGate>{children}</AdminMasterMfaGate>;
}
