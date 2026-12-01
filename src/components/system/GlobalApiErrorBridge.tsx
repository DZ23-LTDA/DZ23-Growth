import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { toastFromApiError } from "@/lib/http/errorMapper";
import { onGlobalApiError, type GlobalApiErrorContext } from "@/lib/http/errorEvents";
import { setOnUnauthorized } from "@/lib/http/authBridge";
import type { ApiError } from "@/lib/http/ApiError";
import { SessionExpiredState } from "@/components/common/states/SessionExpiredState";
import { ServerErrorState } from "@/components/common/states/ServerErrorState";

const READ_METHODS = new Set<GlobalApiErrorContext["method"]>(["GET", "HEAD"]);

/**
 * Mounts once at the app shell:
 *  - toasts uncaught ApiErrors
 *  - shows a full-screen boundary for 401 and non-transient 5xx
 *  - redirects to /auth/login on 401 (single-shot, debounced)
 *
 * 403 never covers the screen (F1-FIX11). A denied read (GET/HEAD) is usually an
 * auxiliary query of a profile without that permission (Financeiro, Contador,
 * Vendedor…): the screen shows its own "sem permissão" state or hides the part,
 * so the bridge stays silent. A denied write gets a clear toast.
 */
export function GlobalApiErrorBridge() {
  const [blockerCode, setBlockerCode] = useState<null | "unauthorized" | "server">(null);
  const navigate = useNavigate();
  const location = useLocation();

  useEffect(() => {
    const off = onGlobalApiError((err: ApiError, ctx: GlobalApiErrorContext) => {
      if (err.code === "forbidden") {
        if (!READ_METHODS.has(ctx.method)) toastFromApiError(err);
        return;
      }
      toastFromApiError(err);
      if (err.code === "unauthorized") setBlockerCode("unauthorized");
      else if (err.code === "server") setBlockerCode("server");
    });
    setOnUnauthorized(() => {
      // Guard against redirect loops from the auth pages themselves.
      if (!location.pathname.startsWith("/auth")) {
        navigate(`/auth/login?from=${encodeURIComponent(location.pathname)}`, { replace: true });
      }
    });
    return () => {
      off();
      setOnUnauthorized(null);
    };
  }, [navigate, location.pathname]);

  // Clear blocker on route change so the app is usable again after the user reacts.
  useEffect(() => {
    setBlockerCode(null);
  }, [location.pathname]);

  if (!blockerCode) return null;
  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-background/95 p-4 backdrop-blur">
      {blockerCode === "unauthorized" && <SessionExpiredState />}
      {blockerCode === "server" && <ServerErrorState />}
    </div>
  );
}
