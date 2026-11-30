import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { toastFromApiError } from "@/lib/http/errorMapper";
import { onGlobalApiError } from "@/lib/http/errorEvents";
import { setOnUnauthorized } from "@/lib/http/authBridge";
import type { ApiError } from "@/lib/http/ApiError";
import { SessionExpiredState } from "@/components/common/states/SessionExpiredState";
import { ForbiddenState } from "@/components/common/states/ForbiddenState";
import { ServerErrorState } from "@/components/common/states/ServerErrorState";

/**
 * Mounts once at the app shell:
 *  - toasts every uncaught ApiError
 *  - shows a full-screen boundary for 401/403 hard failures and non-transient 5xx
 *  - redirects to /auth/login on 401 (single-shot, debounced)
 */
export function GlobalApiErrorBridge() {
  const [blockerCode, setBlockerCode] = useState<null | "unauthorized" | "forbidden" | "server">(null);
  const navigate = useNavigate();
  const location = useLocation();

  useEffect(() => {
    const off = onGlobalApiError((err: ApiError) => {
      toastFromApiError(err);
      if (err.code === "unauthorized") setBlockerCode("unauthorized");
      else if (err.code === "forbidden") setBlockerCode("forbidden");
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
      {blockerCode === "forbidden" && <ForbiddenState />}
      {blockerCode === "server" && <ServerErrorState />}
    </div>
  );
}
