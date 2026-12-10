import type { ReactNode } from "react";
import { useAuth } from "@/hooks/useAuth";
import { isPlatformRole, type AppRole } from "@/types/auth";
import { AccessDeniedPage } from "@/pages/errors/AccessDeniedPage";

interface Props {
  roles: AppRole[];
  children: ReactNode;
}

export function RoleGuard({ roles, children }: Props) {
  const { user } = useAuth();
  const isSuper = isPlatformRole(user?.role);
  if (user && (isSuper || roles.includes(user.role))) return <>{children}</>;
  return <AccessDeniedPage requiredRoles={roles} />;
}
