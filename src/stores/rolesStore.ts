import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { TeamRole } from "./teamStore";
import { registerTenantStore, tenantStorage } from "@/lib/tenantStorage";

export const PERMISSIONS = [
  "ver_crm",
  "editar_crm",
  "excluir_crm",
  "ver_contatos",
  "editar_contatos",
  "ver_financeiro",
  "editar_financeiro",
  "ver_whatsapp",
  "configurar_whatsapp",
  "gerenciar_equipe",
  "gerenciar_integracoes",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const PERMISSION_LABELS: Record<Permission, string> = {
  ver_crm: "Ver CRM",
  editar_crm: "Editar CRM",
  excluir_crm: "Excluir CRM",
  ver_contatos: "Ver contatos",
  editar_contatos: "Editar contatos",
  ver_financeiro: "Ver financeiro",
  editar_financeiro: "Editar financeiro",
  ver_whatsapp: "Ver WhatsApp",
  configurar_whatsapp: "Configurar WhatsApp",
  gerenciar_equipe: "Gerenciar equipe",
  gerenciar_integracoes: "Gerenciar integrações",
};

const ALL: Permission[] = [...PERMISSIONS];
const VIEW_ONLY: Permission[] = ["ver_crm", "ver_contatos", "ver_financeiro", "ver_whatsapp"];

const defaults: Record<TeamRole, Permission[]> = {
  Dono: ALL,
  Administrador: ALL,
  Gerente: ["ver_crm", "editar_crm", "ver_contatos", "editar_contatos", "ver_whatsapp", "ver_financeiro"],
  Atendente: ["ver_crm", "ver_contatos", "ver_whatsapp"],
  Financeiro: ["ver_financeiro", "editar_financeiro", "ver_contatos"],
  Advogado: ["ver_contatos", "ver_whatsapp"],
  Contador: ["ver_financeiro", "editar_financeiro", "ver_contatos"],
  Visualizador: VIEW_ONLY,
};

interface State {
  matrix: Record<TeamRole, Permission[]>;
  toggle: (role: TeamRole, perm: Permission) => void;
  reset: () => void;
}

export const useRolesStore = create<State>()(
  persist(
    (set) => ({
      matrix: defaults,
      toggle: (role, perm) =>
        set((s) => {
          const current = s.matrix[role] ?? [];
          const next = current.includes(perm)
            ? current.filter((p) => p !== perm)
            : [...current, perm];
          return { matrix: { ...s.matrix, [role]: next } };
        }),
      reset: () => set({ matrix: defaults }),
    }),
    { name: "sofia_os_roles", storage: tenantStorage },
  ),
);

registerTenantStore(useRolesStore);
