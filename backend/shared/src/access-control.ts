/**
 * Vocabulário do controle de acesso fino, compartilhado entre o servidor e o navegador.
 *
 * O servidor é quem decide o acesso; o navegador só usa estes nomes para saber qual
 * recurso cada tela exige e esconder o que o servidor já nega.
 *
 * F1-A1 criou os recursos, as ações e os dois tipos; a F2-A2 acrescentou no fim fornecedores,
 * comissões, consulta de crédito, importação de dados e pedidos de privacidade (LGPD do titular);
 * a F3-A1 acrescentou no fim cobranças, conciliação bancária, pagamentos em lote e configurações do
 * financeiro (significado de cada ação nesses recursos em backend/api/src/access-control/presets.ts);
 * a F4-A1, configurações fiscais e notas recebidas; a F5-A1, ordens de serviço e os perfis prontos de
 * operador de caixa, técnico e estoquista (no fim de PRESET_PROFILE_KEYS); a F1-C1 completou com concessão,
 * escopos, acesso efetivo e as chaves dos perfis prontos. O conteúdo de cada perfil pronto
 * (a matriz de permissões) fica só no servidor, em backend/api/src/access-control/presets.ts.
 */
export const ACCESS_RESOURCES = [
  "customers",
  "products",
  "sales",
  "purchases",
  "inventory",
  "pos",
  "finance_receivables",
  "finance_payables",
  "bank_accounts",
  "fiscal",
  "reports",
  "inbox",
  "tasks",
  "calendar",
  "documents",
  "contracts",
  "sofia",
  "settings",
  "users",
  "audit",
  // F2-A2: sempre no fim (ordem estável; o CHECK do banco e a matriz da tela seguem esta ordem).
  "suppliers",
  "commissions",
  "credit_checks",
  "data_imports",
  "privacy_requests",
  // F3-A1: sempre no fim. Cobranças; extratos e conciliação; pagamento em lote e DDA; configurações do
  // financeiro (categorias, centros de custo, régua, alçadas, juros e multa padrão, DRE gerencial).
  "charges",
  "reconciliation",
  "payment_batches",
  "finance_setup",
  // F4-A1: sempre no fim. Configurações fiscais (dados fiscais dos estabelecimentos, certificado,
  // ambiente, regras por operação, emissão e envio automáticos); notas recebidas (DF-e, manifestação
  // e lançamento sugerido).
  "fiscal_setup",
  "fiscal_received",
  // F5-A1: sempre no fim. Ordens de serviço (abrir, executar, cancelar e faturar a OS); significado das
  // ações da F5 em compras, estoque, caixa, agenda e OS em backend/api/src/access-control/presets.ts.
  "service_orders",
] as const;

export const ACCESS_ACTIONS = ["view", "create", "edit", "delete", "approve"] as const;

export type AccessResource = (typeof ACCESS_RESOURCES)[number];
export type AccessAction = (typeof ACCESS_ACTIONS)[number];

/**
 * Áreas da empresa inteira: o que se guarda nelas não é de uma pessoa (conta bancária, extrato, conciliação, lote, DDA, estoque,
 * configurações, usuários, auditoria, notas recebidas). "Só os seus" não tem o que separar ali, então a marca não vale: o servidor
 * não a aceita ao salvar o perfil e, num perfil que já a tinha, a área fica fechada até o administrador escolher (`decideAccess`).
 */
export const COMPANY_WIDE_RESOURCES = [
  "inventory",
  "bank_accounts",
  "settings",
  "users",
  "audit",
  "reconciliation",
  "payment_batches",
  "finance_setup",
  "fiscal_setup",
  "fiscal_received",
] as const satisfies readonly AccessResource[];

/** A área aceita "só os seus"? */
export function supportsOwnOnly(resource: AccessResource): boolean {
  return !(COMPANY_WIDE_RESOURCES as readonly AccessResource[]).includes(resource);
}

/** Ações que um perfil tem num recurso; `ownOnly` limita aos registros do próprio usuário. */
export interface AccessGrant {
  resource: AccessResource;
  actions: AccessAction[];
  ownOnly: boolean;
}

/** Contas bancárias e centros de custo que o perfil enxerga; `"all"` quando não há restrição. */
export interface AccessScopes {
  bankAccountIds: string[] | "all";
  costCenterIds: string[] | "all";
}

/** Acesso efetivo do usuário na empresa atual, calculado pelo servidor. */
export interface EffectiveAccess {
  profileId: string;
  profileName: string;
  isOwner: boolean;
  /** Perfil pronto "Contador", sem mudança. Ausente = não é. */
  isAccountant?: true;
  grants: AccessGrant[];
  scopes: AccessScopes;
}

export const PRESET_PROFILE_KEYS = [
  "dono",
  "administrador",
  "financeiro",
  "vendedor",
  "comprador",
  "atendente",
  "contador",
  "somente_leitura",
  // F5-A1: sempre no fim. Operador de caixa, técnico e estoquista.
  "operador_caixa",
  "tecnico",
  "estoquista",
] as const;

export type PresetProfileKey = (typeof PRESET_PROFILE_KEYS)[number];
