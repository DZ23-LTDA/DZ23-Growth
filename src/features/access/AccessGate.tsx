import type { ReactNode } from "react";

import { ScreenState } from "@/components/ds/ScreenState";

import { useAccess, type AccessAction, type AccessResource } from "./useAccess";

export interface AccessGateProps {
  resource: AccessResource;
  action?: AccessAction;
  /**
   * Tela de todo membro da empresa (o Início): passa sem olhar o perfil. O que há dentro dela
   * continua escondido por recurso (cada cartão pergunta `can`).
   */
  everyMember?: boolean;
  /** F1-FIX7 item 8: outros recursos que também abrem a tela (ex.: Financeiro com receber OU pagar). */
  orResources?: readonly AccessResource[];
  children: ReactNode;
}

const FORBIDDEN_DESCRIPTION =
  // F1-FIX6 item 5: padrão da B3 ("Peça acesso a quem administra a empresa…").
  "O seu perfil de acesso não inclui esta tela. Peça acesso a quem administra a empresa: a liberação fica em Configurações › Usuários e perfis.";

/**
 * F1-C5 — guarda de tela pelo acesso efetivo que veio do servidor (substitui os guardas antigos de
 * permissão por papel e de módulo instalado). Módulo "instalado" e plano não bloqueiam tela (D18); só a permissão.
 *
 * - carregando: o acesso ainda não chegou com a sessão (esqueleto, nunca a tela);
 * - sem permissão: `ScreenState kind="forbidden"` com o que fazer em seguida;
 * - erro: o servidor não devolveu o acesso; nada é liberado (falha fechada) e há como tentar de novo.
 */
export function AccessGate({ resource, action = "view", everyMember = false, orResources = [], children }: AccessGateProps) {
  const { can, status } = useAccess();

  if (everyMember) return <>{children}</>;
  if (status === "loading") return <ScreenState kind="loading" title="Conferindo o seu acesso…" />;
  if (status === "error") {
    return (
      <ScreenState
        kind="error"
        title="Não foi possível confirmar o seu acesso"
        description="O servidor não respondeu com o seu perfil de acesso. Tente de novo; se continuar, saia e entre de novo."
      />
    );
  }
  if (![resource, ...orResources].some((candidate) => can(candidate, action))) {
    return (
      <ScreenState
        kind="forbidden"
        description={FORBIDDEN_DESCRIPTION}
        action={{ label: "Voltar ao Início", to: "/dashboard" }}
      />
    );
  }
  return <>{children}</>;
}
