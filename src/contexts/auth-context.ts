import { createContext } from "react";
import type { AppRole, Session, User } from "@/types/auth";
import type { DeviceSession } from "@/services/auth/auth-api-client";

export interface AuthContextValue {
  user: User | null;
  session: Session | null;
  isAuthenticated: boolean;
  loading: boolean;
  /** Há uma sessão salva, mas o servidor não respondeu na abertura: ela continua valendo e dá para tentar de novo. */
  serverUnavailable?: boolean;
  signIn: (email: string, password: string, tenantSlug?: string, invitationToken?: string) => Promise<User>;
  signInWithPasskey: (email: string) => Promise<User>;
  signInWithGoogleCredential: (credential: string, invitationToken?: string) => Promise<User>;
  /** F1-E3: conclui o login de quem tem 2FA (desafio do login + código do aplicativo ou de recuperação). */
  signInWithTotp: (challengeId: string, code: string) => Promise<User>;
  signUp: (input: { name: string; email: string; password: string; company?: string }) => Promise<User>;
  signOut: () => Promise<void>;
  refreshSession: () => Promise<string | null>;
  listSessions: () => Promise<DeviceSession[]>;
  renameSession: (sessionId: string, deviceLabel: string) => Promise<DeviceSession>;
  revokeSession: (sessionId: string) => Promise<void>;
  revokeOtherSessions: () => Promise<number>;
  /** Apenas para o dono da plataforma em dev: troca o papel exibido sem deslogar. */
  setRole: (role: AppRole) => void;
}

export const AuthContext = createContext<AuthContextValue | null>(null);
