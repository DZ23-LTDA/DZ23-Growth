export type { Session, User } from "@/types/auth";
export { useAuth } from "@/hooks/useAuth";

/** Compatibility exports for the official DZ23 auth store. */
export function guard(): boolean {
  return true;
}

export { useAuth as useRequireAuth } from "@/hooks/useAuth";
