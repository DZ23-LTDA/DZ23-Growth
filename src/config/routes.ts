export const APP_ROUTES = {
  dashboard: "/dashboard",
  crm: "/dashboard/vendas",
  contacts: "/dashboard/contatos",
  inbox: "/dashboard/mensagens",
  sofia: "/dashboard/sofia",
  integrations: "/dashboard/configuracoes/integracoes",
  finance: "/dashboard/financeiro",
  settings: "/dashboard/configuracoes",
  accountSettings: "/dashboard/configuracoes?section=perfil",
  companySettings: "/dashboard/configuracoes?section=empresa",
  teamSettings: "/dashboard/configuracoes?section=equipe",
} as const;
