import type { LucideIcon } from "lucide-react";
import { ScrollText, UserCog } from "lucide-react";
import type { AccessAction, AccessResource } from "../../../backend/shared/src/access-control";

export function normalizeSettingsSection<T extends string>(
  value: unknown,
  validSections: ReadonlySet<string>,
  defaultSection: T,
): T {
  const migratedValue = value === "sessoes"
    ? "seguranca"
    : value === "push" || value === "webhooks"
      ? "notificacoes"
      : value;

  return typeof migratedValue === "string" && validSections.has(migratedValue)
    ? migratedValue as T
    : defaultSection;
}

// ---------------------------------------------------------------------------
// F1-C5: páginas próprias de Configurações (fora das seções da SettingsPage).
// Cada tarefa que cria uma página acrescenta UMA entrada em SETTINGS_PAGE_LINKS.
// ---------------------------------------------------------------------------

export type SettingsPageGroup = "Conta e empresa" | "Segurança e privacidade";

export interface SettingsPageLink {
  id: string;
  label: string;
  to: string;
  icon: LucideIcon;
  /** Grupo do menu de Configurações em que a página aparece. */
  group: SettingsPageGroup;
  /** O mesmo acesso que a rota exige; sem ele, a entrada não aparece. */
  access: { resource: AccessResource; action: AccessAction };
}

export const ACCESS_PROFILES_PATH = "/dashboard/configuracoes/usuarios-e-perfis";
export const AUDIT_PATH = "/dashboard/configuracoes/auditoria";

export const SETTINGS_PAGE_LINKS: readonly SettingsPageLink[] = [
  {
    id: "usuarios-e-perfis",
    label: "Usuários e perfis",
    to: ACCESS_PROFILES_PATH,
    icon: UserCog,
    group: "Conta e empresa",
    access: { resource: "users", action: "edit" },
  },
  {
    id: "auditoria",
    label: "Auditoria",
    to: AUDIT_PATH,
    icon: ScrollText,
    group: "Segurança e privacidade",
    access: { resource: "audit", action: "view" },
  },
];

/** Entradas que a pessoa pode abrir, pelo acesso efetivo do servidor (`useAccess().can`). */
export function visibleSettingsPageLinks(
  can: (resource: AccessResource, action?: AccessAction) => boolean,
): SettingsPageLink[] {
  return SETTINGS_PAGE_LINKS.filter((link) => can(link.access.resource, link.access.action));
}
