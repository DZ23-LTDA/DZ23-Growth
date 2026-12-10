/**
 * The owner of a small business sees their own job title on the screen. It used
 * to read "operator" — an English identifier from the authorisation model, shown
 * verbatim in Settings and in the company switcher. These are the words the
 * product already uses everywhere else for the same idea.
 */
const ROLE_LABEL: Record<string, string> = {
  // ADM-SEP: um papel só; o apelido legado super_admin mostra o mesmo nome.
  platform_owner: "Dono da Plataforma DZ23",
  super_admin: "Dono da Plataforma DZ23",
  tenant_owner: "Proprietário",
  tenant_admin: "Administrador",
  company_owner: "Proprietário da empresa",
  company_admin: "Administrador da empresa",
  admin: "Administrador",
  manager: "Gestor",
  operator: "Operador",
  viewer: "Somente leitura",
  lawyer: "Jurídico",
  accountant: "Contabilidade",
  financial: "Financeiro",
  user: "Usuário",
  system: "Sistema",
  sofia: "Sofia",
};

/** Falls back to the raw value: a missing translation must not blank the field. */
export function roleLabel(role: string | null | undefined): string {
  if (!role) return "—";
  return ROLE_LABEL[role] ?? role;
}
