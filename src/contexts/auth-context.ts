import { createContext } from "react";
import type { AppRole, Permission, Session, User } from "@/types/auth";
import type { DeviceSession } from "@/services/auth/auth-api-client";

export interface AuthContextValue {
  user: User | null;
  session: Session | null;
  isAuthenticated: boolean;
  loading: boolean;
  signIn: (email: string, password: string, tenantSlug?: string) => Promise<User>;
  signInWithPasskey: (email: string) => Promise<User>;
  signInWithGoogleCredential: (credential: string) => Promise<User>;
  signUp: (input: { name: string; email: string; password: string; company?: string }) => Promise<User>;
  signOut: () => Promise<void>;
  refreshSession: () => Promise<string | null>;
  listSessions: () => Promise<DeviceSession[]>;
  renameSession: (sessionId: string, deviceLabel: string) => Promise<DeviceSession>;
  revokeSession: (sessionId: string) => Promise<void>;
  revokeOtherSessions: () => Promise<number>;
  /** Apenas para super_admin / dev: troca o papel exibido sem deslogar. */
  setRole: (role: AppRole, permissionsOverride?: Permission[]) => void;
}

export const AuthContext = createContext<AuthContextValue | null>(null);
