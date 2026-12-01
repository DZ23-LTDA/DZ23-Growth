import { useLayoutEffect } from "react";
import { RouterProvider } from "react-router/dom";

import { AppErrorBoundary } from "@/components/common/AppErrorBoundary";
import { router } from "@/app/router";
import { applySearchIndexPolicy } from "@/app/search-index-policy";
import { AppProviders } from "@/providers/AppProviders";
import "@/styles.css";

/** F1-E2: depois de trocar de empresa, vai ao Início sem deixar a tela anterior no histórico. */
function navigateAfterCompanySwitch(path: string) {
  return router.navigate(path, { replace: true });
}

export default function ApplicationRoot() {
  useLayoutEffect(() => {
    const syncPolicy = () => {
      const isPrerenderCapture =
        (window as Window & { __DZ23_PRERENDER_CAPTURE__?: boolean }).__DZ23_PRERENDER_CAPTURE__ === true;
      applySearchIndexPolicy(document, window.location.hostname, router.state.location.pathname, {
        prerenderCapture: isPrerenderCapture,
      });
    };

    syncPolicy();
    return router.subscribe(syncPolicy);
  }, []);

  return <AppErrorBoundary scope="app"><AppProviders navigateAfterCompanySwitch={navigateAfterCompanySwitch}><RouterProvider router={router} /></AppProviders></AppErrorBoundary>;
}
