import { create } from "zustand";
import { persist } from "zustand/middleware";
import { runtime } from "@/config/runtime";
import { registerTenantStore, tenantStorage } from "@/lib/tenantStorage";

export type TeamRole =
  | "Dono"
  | "Administrador"
  | "Gerente"
  | "Atendente"
  | "Vendedor"
  | "Financeiro"
  | "Advogado"
  | "Contador"
  | "Visualizador";

export type TeamStatus = "Ativo" | "Pendente" | "Bloqueado";

export interface TeamMember {
  id: string;
  name: string;
  email: string;
  role: TeamRole;
  status: TeamStatus;
}

const uid = () => Math.random().toString(36).slice(2, 10);

const devSeed: TeamMember[] = [
  { id: uid(), name: "Ana Souza", email: "ana.souza@sofia.os", role: "Dono", status: "Ativo" },
  { id: uid(), name: "Bruno Lima", email: "bruno@sofia.os", role: "Administrador", status: "Ativo" },
  { id: uid(), name: "Carla Dias", email: "carla@sofia.os", role: "Gerente", status: "Ativo" },
  { id: uid(), name: "Diego Rocha", email: "diego@sofia.os", role: "Atendente", status: "Pendente" },
];

const seed: TeamMember[] = runtime.USE_REST_API ? [] : devSeed;

interface State {
  members: TeamMember[];
  invite: (data: Omit<TeamMember, "id" | "status">) => TeamMember;
  update: (id: string, patch: Partial<TeamMember>) => void;
  remove: (id: string) => void;
  setStatus: (id: string, status: TeamStatus) => void;
}

export const useTeamStore = create<State>()(
  persist(
    (set) => ({
      members: seed,
      invite: (data) => {
        const m: TeamMember = { ...data, id: uid(), status: "Pendente" };
        set((s) => ({ members: [m, ...s.members] }));
        return m;
      },
      update: (id, patch) =>
        set((s) => ({ members: s.members.map((m) => (m.id === id ? { ...m, ...patch } : m)) })),
      remove: (id) => set((s) => ({ members: s.members.filter((m) => m.id !== id) })),
      setStatus: (id, status) =>
        set((s) => ({ members: s.members.map((m) => (m.id === id ? { ...m, status } : m)) })),
    }),
    { name: "sofia_os_team", storage: tenantStorage },
  ),
);

registerTenantStore(useTeamStore);
