import { BRANCH_LABELS } from "@/app/modules/branch-profiles";
import type { Tenant } from "@/types/tenant";

/**
 * F1-E2 — regras do seletor de empresa, fora do componente para serem testadas e reusadas.
 */

/** Acima disto o seletor mostra a busca por nome. */
export const COMPANY_SEARCH_THRESHOLD = 7;

/**
 * "Adicionar empresa" abre o cadastro da F1-F1 em modo "nova empresa" (cria no mesmo inquilino e
 * troca para ela no fim). A F1-F1 lê este parâmetro.
 */
export const NEW_COMPANY_ONBOARDING_PATH = "/onboarding?modo=nova-empresa";

/**
 * F2-H1 (F1-N): o fluxo existe de ponta a ponta (`POST /api/companies/additional` + troca de sessão).
 * O botão aparece só para quem o servidor deixa criar (`canAddCompany`).
 */
export const NEW_COMPANY_FLOW_AVAILABLE = true;

/** Papéis do INQUILINO que criam empresa (o mesmo do servidor: create-additional-company.ts). */
const ADD_COMPANY_ROLES: readonly string[] = ["tenant_owner", "tenant_admin", "platform_owner"];

/**
 * Quem vê "Adicionar empresa": o papel que o servidor manda no `/me` (`effectiveRole`, guardado em
 * `user.backendRole`), que é o papel do inquilino quando a pessoa é dona ou administradora dele.
 * Só esconde o botão de quem não pode; a decisão de verdade é do servidor (403).
 */
export function canAddCompany(backendRole: string | null | undefined): boolean {
  return typeof backendRole === "string" && ADD_COMPANY_ROLES.includes(backendRole);
}

/** Nome do ramo para o dono ler; sem ramo (ou ramo desconhecido) diz isso, sem inventar. */
export function companyBranchLabel(branch: string | null | undefined): string {
  if (branch && Object.prototype.hasOwnProperty.call(BRANCH_LABELS, branch)) {
    return BRANCH_LABELS[branch as keyof typeof BRANCH_LABELS];
  }
  return BRANCH_LABELS.nao_definido;
}

function fold(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLocaleLowerCase("pt-BR")
    .trim();
}

/** Filtra por nome, sem diferenciar maiúsculas nem acentos ("cafe" acha "Café da Praça"). */
export function filterCompanies(tenants: readonly Tenant[], query: string): Tenant[] {
  const needle = fold(query);
  if (!needle) return [...tenants];
  return tenants.filter((tenant) => fold(tenant.company.name).includes(needle));
}

const MEMBERSHIP_ROLE_LABEL: Readonly<Record<string, string>> = {
  owner: "Proprietário",
  admin: "Administrador",
  manager: "Gestor",
  agent: "Operador",
  viewer: "Somente leitura",
};

/** Papel da pessoa naquela empresa, em português. */
export function membershipRoleLabel(role: string | null | undefined): string {
  if (!role) return "";
  return MEMBERSHIP_ROLE_LABEL[role] ?? role;
}
