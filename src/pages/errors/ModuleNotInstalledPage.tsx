import { useState } from "react";
import { Link } from "react-router";
import { PackageOpen } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { SofiaMascot } from "@/components/sofia/SofiaMascot";
import { useAuth } from "@/hooks/useAuth";
import { MODULES } from "@/stores/modulesStore";
import { runtime } from "@/config/runtime";
import { useWorkspaceModulesState } from "@/features/modules/workspaceModulesApi";

export function ModuleNotInstalledPage({ moduleId }: { moduleId: string }) {
  const { user } = useAuth();
  const workspaceModules = useWorkspaceModulesState({ enabled: runtime.USE_REST_API });
  const [installing, setInstalling] = useState(false);
  const isAdmin =
    user?.role === "admin" || user?.role === "platform_owner" || user?.isPlatformAdmin === true;
  const module = MODULES.find((m) => m.id === moduleId);

  const installModule = async () => {
    if (!module || !runtime.USE_REST_API || installing) return;
    setInstalling(true);
    try {
      for (const dependencyId of module.dependencies ?? []) {
        if (workspaceModules.activeMap[dependencyId] !== true) {
          await workspaceModules.activate(dependencyId);
        }
      }
      await workspaceModules.activate(module.id);
      toast.success(`${module.name} instalado para esta empresa`);
    } catch (error) {
      const message = error instanceof Error && error.message
        ? error.message
        : "Não foi possível instalar o módulo agora.";
      toast.error(message);
    } finally {
      setInstalling(false);
    }
  };

  return (
    <div className="mx-auto flex max-w-2xl flex-col items-center justify-center gap-6 py-16 text-center">
      <div className="rounded-full bg-blue-50 p-4 text-blue-600 ring-1 ring-blue-200">
        <PackageOpen className="h-8 w-8" />
      </div>
      <div className="space-y-2">
        <h1 className="text-2xl font-semibold tracking-tight">Módulo não instalado</h1>
        <p className="max-w-md text-sm text-muted-foreground">
          O módulo <strong>{module?.name ?? moduleId}</strong> ainda não está ativo para esta empresa.
          Um administrador pode instalá-lo para liberar a rota e os recursos.
        </p>
      </div>
      <div className="flex items-center gap-3">
        <SofiaMascot variant="icon" state="thinking" size="sm" animated />
        <span className="text-xs text-muted-foreground">
          Sofia: posso recomendar este módulo se ele combina com o seu negócio.
        </span>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-3">
        {isAdmin && (
          <Button onClick={() => void installModule()} disabled={installing || !module}>
            <PackageOpen className="mr-2 h-4 w-4" />
            {installing ? "Instalando..." : `Instalar ${module?.name ?? "módulo"}`}
          </Button>
        )}
        <Button asChild variant="secondary">
          <Link to="/dashboard">Voltar ao Dashboard</Link>
        </Button>
      </div>
    </div>
  );
}

export default ModuleNotInstalledPage;
