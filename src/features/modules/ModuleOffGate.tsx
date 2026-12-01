import type { ReactNode } from "react";

import { ModuleNotInstalledPage } from "@/pages/errors/ModuleNotInstalledPage";
import { useEffectiveModuleActiveMap } from "./workspaceModulesApi";

/**
 * F1-FIX16 item 1: quando a empresa DESLIGOU um módulo, o servidor nega as rotas dele (409
 * WORKSPACE_MODULE_NOT_INSTALLED). O front só esconde o que o servidor já nega: em vez da tela,
 * que só daria erro, mostra "Módulo não instalado" com o caminho para instalar.
 *
 * Só bloqueia o desligado explícito (DEC-34: sem estado salvo, o módulo está ativo). Plano e
 * permissão continuam decididos no servidor e pela permissão de ver (o menu não muda).
 */
export function ModuleOffGate({ moduleId, children }: { moduleId: string; children: ReactNode }) {
  const activeMap = useEffectiveModuleActiveMap();
  if (activeMap[moduleId] === false) return <ModuleNotInstalledPage moduleId={moduleId} />;
  return <>{children}</>;
}
