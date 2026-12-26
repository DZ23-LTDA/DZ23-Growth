import { useEffect, useState } from "react";
import { Outlet, useLocation } from "react-router";

import { MainLandmarkProvider } from "@/components/layout/main-landmark";
import { MobileNav } from "@/components/layout/MobileNav";
import { PosQueueSync } from "@/components/layout/PosQueueSync";
import { Sidebar } from "@/components/layout/Sidebar";
import { APP_MAIN_CONTENT_ID, SkipLink } from "@/components/layout/SkipLink";
import { Topbar } from "@/components/layout/Topbar";
import { useIsWideShell } from "@/components/layout/useShellMenu";
import { PwaInstallPrompt } from "@/components/pwa/PwaInstallPrompt";
import { CommandPalette } from "@/components/system/CommandPalette";
import { GlobalApiErrorBridge } from "@/components/system/GlobalApiErrorBridge";
import { OfflineBanner } from "@/components/system/OfflineBanner";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { runtime } from "@/config/runtime";
import { useAccess } from "@/features/access/useAccess";
import { useWorkspaceModulesState } from "@/features/modules/workspaceModulesApi";
import { useAuth } from "@/hooks/useAuth";
import { useMe } from "@/hooks/useMe";
import { useTenant } from "@/hooks/useTenant";
import { useTrackRecent } from "@/hooks/useTrackRecent";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/stores/authStore";

/** Só chama useMe() quando a API real está ativa; em mock hidrata via contexts. */
function MeBootstrap() {
  useMe();
  return null;
}

function ModulesBootstrap() {
  useWorkspaceModulesState({ enabled: runtime.USE_REST_API });
  return null;
}

/**
 * Sessão, acesso e empresa carregados. O acesso efetivo chega junto do `/api/auth/me` (F1-C5), sem
 * chamada própria; com a API real, também espera o `/me` hidratar o `authStore`.
 */
function useShellReady(): boolean {
  const { user, loading } = useAuth();
  const { tenant } = useTenant();
  const { status: accessStatus } = useAccess();
  const meReady = useAuthStore((state) => state.ready);
  return (
    !loading &&
    Boolean(user) &&
    accessStatus !== "loading" &&
    Boolean(tenant?.company?.id) &&
    (!runtime.USE_REST_API || meReady)
  );
}

/** I4 mede o tempo até `body[data-shell-ready="true"]`. */
function useShellReadyMarker(ready: boolean) {
  useEffect(() => {
    if (!ready) return undefined;
    document.body.dataset.shellReady = "true";
    return () => {
      delete document.body.dataset.shellReady;
    };
  }, [ready]);
}

/**
 * Shell do app de empresa (F1-B4).
 *
 * Ordem no DOM: skip-link → cabeçalho → menu principal → conteúdo. A partir de 768 px o menu fica
 * na lateral; abaixo, o menu vira gaveta e aparece a barra fixa com os atalhos do ramo. O Admin
 * Master (`AdminMasterRoot`) não usa este shell.
 */
export function AppShell() {
  const location = useLocation();
  const wide = useIsWideShell();
  const [menuOpen, setMenuOpen] = useState(false);
  useTrackRecent();
  useShellReadyMarker(useShellReady());

  // Ao virar tela larga, a gaveta deixa de existir.
  useEffect(() => {
    if (wide) setMenuOpen(false);
  }, [wide]);

  return (
    <div className="min-h-screen min-w-0 bg-background text-foreground">
      <SkipLink />
      {runtime.USE_REST_API && <MeBootstrap />}
      {runtime.USE_REST_API && <ModulesBootstrap />}
      {runtime.USE_REST_API && <PosQueueSync />}
      <div className="flex min-h-screen min-w-0 flex-col">
        <OfflineBanner />
        <Topbar />
        <div className="flex min-w-0 flex-1">
          {wide && <Sidebar />}
          <main
            key={location.pathname}
            id={APP_MAIN_CONTENT_ID}
            tabIndex={-1}
            className={cn(
              "mx-auto w-full min-w-0 max-w-none flex-1 px-4 py-6 md:px-8 md:py-8",
              // A barra fixa embaixo não pode cobrir o fim do conteúdo.
              !wide && "pb-24",
            )}
          >
            <PwaInstallPrompt />
            <MainLandmarkProvider>
              <Outlet />
            </MainLandmarkProvider>
          </main>
        </div>
      </div>

      {!wide && (
        <>
          <MobileNav onOpenMenu={() => setMenuOpen(true)} menuOpen={menuOpen} />
          <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
            <SheetContent side="left" className="w-[min(90vw,20rem)] overflow-y-auto p-0">
              <SheetTitle className="sr-only">Menu principal</SheetTitle>
              <SheetDescription className="sr-only">Todas as telas do DZ23.</SheetDescription>
              <Sidebar mobile onNavigate={() => setMenuOpen(false)} />
            </SheetContent>
          </Sheet>
        </>
      )}

      <CommandPalette />
      <GlobalApiErrorBridge />
    </div>
  );
}
