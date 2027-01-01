import { createContext } from "react";
import type { AppRole, Session, User } from "@/types/auth";
import type { DeviceSession } from "@/services/auth/auth-api-client";

export type PasskeyStep =
  | { kind: "tenant"; challengeId: string; tenantSlug: string }
  | { kind: "password"; challengeId: string; password: string }
  /** A senha primeiro e a chave depois: para a chave que o aparelho não acha sozinho. */
  | { kind: "password_first"; email: string; password: string; tenantSlug?: string };

export interface AuthContextValue {
  user: User | null;
  session: Session | null;
  isAuthenticated: boolean;
  loading: boolean;
  /** Há uma sessão salva, mas o servidor não respondeu na abertura: ela continua valendo e dá para tentar de novo. */
  serverUnavailable?: boolean;
  signIn: (email: string, password: string, tenantSlug?: string, invitationToken?: string) => Promise<User>;
  signInWithPasskey: (email: string) => Promise<User>;
  /** Os outros passos da entrada com chave de acesso: empresa ou senha, sem pedir a chave de novo, ou a senha antes da chave. */
  signInWithPasskeyStep: (step: PasskeyStep) => Promise<User>;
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
