import type { ReactNode } from "react";
import { useAuth } from "@/hooks/useAuth";
import { useModulesStore } from "@/stores/modulesStore";
import { ModuleNotInstalledPage } from "@/pages/errors/ModuleNotInstalledPage";
import { FeatureLockedPage } from "@/pages/errors/FeatureLockedPage";
import { useSubscription } from "@/features/billing/useSubscription";
import { featureForModule, isPlatformBypassRole } from "@/features/billing/licenseFeatures";
import { runtime } from "@/config/runtime";
import { useWorkspaceModulesState } from "@/features/modules/workspaceModulesApi";

interface Props {
  moduleId: string;
  children: ReactNode;
}

/** Bloqueia o conteúdo se o módulo não estiver ativo no tenant atual. */
export function ModuleGuard({ moduleId, children }: Props) {
  const { user } = useAuth();
  const localActive = useModulesStore((s) => s.active[moduleId]);
  const workspaceModules = useWorkspaceModulesState({ enabled: runtime.USE_REST_API });
  const { loading, hasFeature } = useSubscription();
  const isSuper = isPlatformBypassRole(user?.role, user?.isPlatformAdmin);
  const requiredFeature = featureForModule(moduleId);
  const active = runtime.USE_REST_API ? workspaceModules.activeMap[moduleId] : localActive;

  if (!isSuper && !loading && requiredFeature && !hasFeature(requiredFeature)) {
    return <FeatureLockedPage featureKey={requiredFeature} moduleId={moduleId} />;
  }

  if (!isSuper && runtime.USE_REST_API && workspaceModules.isLoading && active !== true) {
    return (
      <div className="mx-auto max-w-2xl py-16 text-center text-sm text-muted-foreground">
        Carregando permissões do módulo...
      </div>
    );
  }

  // A licença pode ser ignorada por administradores da plataforma, mas a
  // instalação continua sendo uma decisão explícita da empresa. O backend
  // aplica a mesma regra e rejeita operações de módulos não instalados.
  if (active) return <>{children}</>;
  return <ModuleNotInstalledPage moduleId={moduleId} />;
}
