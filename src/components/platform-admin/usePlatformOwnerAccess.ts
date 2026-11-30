import { useAuth } from "@/hooks/useAuth";
import { useAuthStore } from "@/stores/authStore";

export function usePlatformOwnerAccess(): boolean {
  const { user } = useAuth();
  const effectiveRole = useAuthStore((s) => s.effectiveRole);
  const permissions = useAuthStore((s) => s.permissions);

  const role = user?.role ?? null;
  const perms = new Set<string>([...(user?.permissions ?? []), ...permissions]);

  if (role === "platform_owner") return true;
  if (effectiveRole === "platform_owner") return true;
  if (perms.has("platform.admin") || perms.has("platform.read")) return true;
  return false;
}
