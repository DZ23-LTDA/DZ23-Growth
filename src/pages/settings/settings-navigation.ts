import type { LucideIcon } from "lucide-react";
import { BadgePercent, Boxes, CalendarClock, FileCheck2, FileUp, ScrollText, ShieldCheck, Store, UserCog, Wallet } from "lucide-react";
import { FINANCE_SETTINGS_PATH } from "@/features/finance-settings/paths";
import { FISCAL_SETUP_PATH } from "@/features/fiscal/paths";
import { IMPORT_DATA_PATH } from "@/features/imports/paths";

export { IMPORT_DATA_PATH };
/** F4-I5: Configurações › Fiscal (certificado A1, regime, ambiente, regras). */
export const FISCAL_SETTINGS_PATH = FISCAL_SETUP_PATH;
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

export type SettingsPageGroup = "Conta e empresa" | "Operação" | "Segurança e privacidade";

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

/** Configurações › Menu: itens fixados no menu principal (F3-FIX-TELAS2). Seção da própria página de Configurações. */
export const MENU_SETTINGS_PATH = "/dashboard/configuracoes?section=menu";
export const ACCESS_PROFILES_PATH = "/dashboard/configuracoes/usuarios-e-perfis";
export const AUDIT_PATH = "/dashboard/configuracoes/auditoria";
export const SALES_SETTINGS_PATH = "/dashboard/configuracoes/vendas";
export const PRIVACY_REQUESTS_PATH = "/dashboard/configuracoes/privacidade-titulares";
/** F5-F2 (junção da onda 7): Configurações › Estoque (depósitos e o padrão de venda). */
export const INVENTORY_SETTINGS_PATH = "/dashboard/configuracoes/estoque";
/**
 * F5-E6 (junção da onda 8): Configurações › Agenda (expediente e folgas dos profissionais). Mesmo valor de `AGENDA_SETTINGS_PATH`
 * em `features/appointments/api.ts` (conferido em `src/app/f5-juncao-o8.test.tsx`); não é importado de lá porque os roteiros de
 * `scripts/` leem este arquivo no Node, que não carrega o `business-date.ts` que a API da agenda usa.
 */
export const AGENDA_SETTINGS_PATH = "/dashboard/configuracoes/agenda";
/**
 * FIX-O8 (P-D7-c, junção): Configurações › Caixa. Mesmo valor de `POS_SETTINGS_PATH` em `features/pos/PosSettingsForm.tsx`
 * (conferido em `src/app/f5-juncao-fix-o8.test.tsx`); não é importado de lá pelo mesmo motivo da Agenda (os roteiros de `scripts/`).
 */
export const POS_SETTINGS_PATH = "/dashboard/configuracoes/caixa";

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
  {
    // F2-G4: tabelas de preço, vendedores, regras de comissão e numeração. Ver exige settings.view
    // (a rota); gravar exige settings.edit (regras de comissão: também commissions.approve).
    id: "vendas",
    label: "Vendas",
    to: SALES_SETTINGS_PATH,
    icon: BadgePercent,
    group: "Conta e empresa",
    access: { resource: "settings", action: "view" },
  },
  {
    // F3-I7: categorias, centros de custo, padrões, régua de cobrança, alçadas e o que não veio do financeiro antigo.
    // Ver exige finance_setup.view (a rota); gravar exige finance_setup.edit (o servidor confere).
    id: "financeiro",
    label: "Financeiro",
    to: FINANCE_SETTINGS_PATH,
    icon: Wallet,
    group: "Conta e empresa",
    access: { resource: "finance_setup", action: "view" },
  },
  {
    // F4-I5: certificado A1, regime por vigência, ambiente, regras por operação e envio automático. Ver exige fiscal_setup.view
    // (a rota); gravar exige edit; trocar para produção e ligar o envio automático exigem approve (o servidor confere).
    id: "fiscal",
    label: "Fiscal e certificado",
    to: FISCAL_SETTINGS_PATH,
    icon: FileCheck2,
    group: "Operação",
    access: { resource: "fiscal_setup", action: "view" },
  },
  {
    // F5-F2 (junção da onda 7): depósitos da empresa e o depósito padrão de venda. Ver exige inventory.view (a rota); criar,
    // renomear, trocar o padrão e desativar exigem inventory.edit (o servidor confere).
    id: "estoque",
    label: "Estoque",
    to: INVENTORY_SETTINGS_PATH,
    icon: Boxes,
    group: "Operação",
    access: { resource: "inventory", action: "view" },
  },
  {
    // F5-E6 (junção da onda 8): expediente semanal e folgas de cada profissional. Ver exige calendar.view (a rota); gravar exige
    // calendar.edit ("só os seus" mexe só no próprio expediente; o servidor confere).
    id: "agenda",
    label: "Agenda",
    to: AGENDA_SETTINGS_PATH,
    icon: CalendarClock,
    group: "Operação",
    access: { resource: "calendar", action: "view" },
  },
  {
    // FIX-O8 (P-D7-c, junção): venda sem internet, fechamento cego e etiqueta de balança da empresa inteira. A rota abre com
    // pos.view (o operador lê o formato da etiqueta), mas a entrada só aparece para quem grava: pos.approve (o servidor confere).
    id: "caixa",
    label: "Caixa",
    to: POS_SETTINGS_PATH,
    icon: Store,
    group: "Operação",
    access: { resource: "pos", action: "approve" },
  },
  {
    // F2-H4: fila de pedidos do titular (LGPD art. 18). Ver exige privacy_requests.view (a rota);
    // registrar, create; concluir, recusar, exportar e anonimizar, approve (o servidor confere).
    id: "privacidade-titulares",
    label: "Pedidos de titulares (LGPD)",
    to: PRIVACY_REQUESTS_PATH,
    icon: ShieldCheck,
    group: "Segurança e privacidade",
    access: { resource: "privacy_requests", action: "view" },
  },
  {
    // F2-G7: assistente de importação (planilha e migração de outro ERP). Abrir exige data_imports.create
    // (a rota); gravar também exige create no destino e desfazer, delete (o servidor confere).
    id: "importar-dados",
    label: "Importar dados",
    to: IMPORT_DATA_PATH,
    icon: FileUp,
    group: "Conta e empresa",
    access: { resource: "data_imports", action: "create" },
  },
];

/** Entradas que a pessoa pode abrir, pelo acesso efetivo do servidor (`useAccess().can`). */
export function visibleSettingsPageLinks(
  can: (resource: AccessResource, action?: AccessAction) => boolean,
): SettingsPageLink[] {
  return SETTINGS_PAGE_LINKS.filter((link) => can(link.access.resource, link.access.action));
}
