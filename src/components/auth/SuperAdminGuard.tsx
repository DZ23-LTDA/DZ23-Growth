import type { ReactNode } from "react";
import { useAuth } from "@/hooks/useAuth";
import { SuperAdminOnlyPage } from "@/pages/errors/SuperAdminOnlyPage";

export function SuperAdminGuard({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const isSuper = user?.role === "super_admin" || user?.isPlatformAdmin === true;
  if (isSuper) return <>{children}</>;
  return <SuperAdminOnlyPage />;
}
