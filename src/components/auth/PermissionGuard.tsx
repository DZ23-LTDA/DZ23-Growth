import type { ReactNode } from "react";
import { useAuth } from "@/hooks/useAuth";
import type { Permission } from "@/types/auth";
import { AccessDeniedPage } from "@/pages/errors/AccessDeniedPage";

interface Props {
  permission: Permission;
  children: ReactNode;
}

export function PermissionGuard({ permission, children }: Props) {
  const { user, loading } = useAuth();
  if (loading) {
    return (
      <div className="mx-auto max-w-2xl py-16 text-center text-sm text-muted-foreground" role="status">
        Carregando permissões...
      </div>
    );
  }
  const isSuper = user?.role === "super_admin";
  const ok = !!user && (isSuper || (user.permissions ?? []).includes(permission));
  if (ok) return <>{children}</>;
  return <AccessDeniedPage requiredPermission={permission} />;
}
