import { lazy, Suspense } from "react";
import type { RouteObject } from "react-router";
import { AppErrorBoundary } from "@/components/common/AppErrorBoundary";
import { LoadingSkeleton } from "@/components/common/LoadingSkeleton";
import { RouteErrorElement } from "@/components/common/RouteErrorElement";
import { LegacyPathRedirect } from "@/components/routing/LegacyRouteRedirects";
import { AccessGate } from "@/features/access/AccessGate";
import { loadLazyModule } from "@/lib/lazy-module-recovery";
import { MODULE_REGISTRY } from "./registry";
import { isAvailable, type ModuleEntry } from "./types";

/** Caminho relativo ao layout autenticado ("/dashboard/vendas" → "dashboard/vendas"). */
function childPath(path: string): string {
  return path.replace(/^\/+/u, "");
}

/**
 * Rotas do app de empresa geradas pelo registro: uma rota protegida por módulo que já
 * funciona nesta fase, mais um redirecionamento por endereço antigo.
 *
 * Cada tela vem sob demanda (um pedaço por rota) e fica atrás do `AccessGate` (F1-C5), que
 * pergunta ao acesso efetivo do servidor se a pessoa pode ver o recurso do módulo. Módulo
 * ativo e plano não bloqueiam a rota (D18).
 */
export function buildModuleRoutes(registry: readonly ModuleEntry[] = MODULE_REGISTRY): RouteObject[] {
  const routes: RouteObject[] = [];
  for (const entry of registry) {
    if (!isAvailable(entry.availableFrom)) continue;
    const Page = lazy(() => loadLazyModule(entry.page));
    routes.push({
      path: childPath(entry.path),
      handle: { moduleId: entry.id, access: entry.access },
      element: (
        <AppErrorBoundary scope={entry.path}>
          <Suspense fallback={<LoadingSkeleton />}>
            <AccessGate
              resource={entry.access.resource}
              action={entry.access.action}
              everyMember={entry.access.everyMember === true}
              {...(entry.access.orResources ? { orResources: entry.access.orResources } : {})}
            >
              <Page />
            </AccessGate>
          </Suspense>
        </AppErrorBoundary>
      ),
      errorElement: <RouteErrorElement />,
    });
    for (const legacyPath of entry.legacyPaths ?? []) {
      routes.push({
        path: childPath(legacyPath),
        element: <LegacyPathRedirect from={`/${childPath(legacyPath)}`} to={entry.path} />,
        errorElement: <RouteErrorElement />,
      });
    }
  }
  return routes;
}
