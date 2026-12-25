import { MODULE_REGISTRY, canOpenModule } from "@/app/modules/registry";
import type { UseAccessResult } from "@/features/access/useAccess";
import type { WorkspaceItem } from "@/types/workspace";

/**
 * FIX-J2 (J2-D3): dos favoritos e recentes guardados, só os que a pessoa pode abrir AGORA (o acesso dela pode ter mudado depois). A tela do
 * atalho é a do registro com o caminho mais específico; caminho fora do registro continua, e a própria tela confere o acesso. O que
 * some da lista não é apagado: volta se o acesso voltar.
 */
export function visibleShortcuts<T extends WorkspaceItem>(items: readonly T[], can: UseAccessResult["can"]): T[] {
  return items.filter((item) => {
    if (typeof item?.path !== "string") return false;
    const entry = MODULE_REGISTRY
      .filter((candidate) => item.path === candidate.path || item.path.startsWith(`${candidate.path}/`))
      .reduce<(typeof MODULE_REGISTRY)[number] | undefined>((best, candidate) => (!best || candidate.path.length > best.path.length ? candidate : best), undefined);
    return !entry || canOpenModule(entry, can);
  });
}