import { Outlet, useLocation } from "react-router";
import { Sidebar } from "@/components/layout/Sidebar";
import { Topbar } from "@/components/layout/Topbar";
import { OfflineBanner } from "@/components/system/OfflineBanner";
import { PwaInstallPrompt } from "@/components/pwa/PwaInstallPrompt";
import { CommandPalette } from "@/components/system/CommandPalette";
import { GlobalApiErrorBridge } from "@/components/system/GlobalApiErrorBridge";
import { useTrackRecent } from "@/hooks/useTrackRecent";
import { useMe } from "@/hooks/useMe";
import { runtime } from "@/config/runtime";
import { useWorkspaceModulesState } from "@/features/modules/workspaceModulesApi";
import { MainLandmarkProvider } from "@/components/layout/main-landmark";

/** Só chama useMe() quando a API real está ativa; em mock hidrata via contexts. */
function MeBootstrap() {
  useMe();
  return null;
}

function ModulesBootstrap() {
  useWorkspaceModulesState({ enabled: runtime.USE_REST_API });
  return null;
}

export function AppShell() {
  const location = useLocation();
  useTrackRecent();

  return (
    <div className="min-h-screen bg-background text-foreground">
      {runtime.USE_REST_API && <MeBootstrap />}
      {runtime.USE_REST_API && <ModulesBootstrap />}
      <div className="flex min-h-screen">
        <Sidebar />
        <div className="flex min-w-0 flex-1 flex-col">
          <OfflineBanner />
          <Topbar />
          {/* F0-D9: alvo do link "pular para o conteúdo" (#main-content); tabIndex -1 recebe o
              foco sem entrar na ordem do Tab. */}
          <main
            key={location.pathname}
            id="main-content"
            tabIndex={-1}
            className="mx-auto w-full max-w-none flex-1 px-4 py-6 md:px-8 md:py-8"
          >
            <PwaInstallPrompt />
            <MainLandmarkProvider>
              <Outlet />
            </MainLandmarkProvider>
          </main>
        </div>
      </div>
      <CommandPalette />
      <GlobalApiErrorBridge />
    </div>
  );
}
