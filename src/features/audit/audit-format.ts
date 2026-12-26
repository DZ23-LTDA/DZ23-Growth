import { formatInstant, type InstantZone } from "@/lib/instante";
import { RESOURCE_LABELS } from "@/pages/settings/access-profiles-model";

/**
 * F1-D4 — como a trilha de auditoria aparece para um dono leigo: nomes de áreas, ações e campos em
 * português, valores em reais, datas no fuso da empresa e o nome de quem fez (nunca o id).
 */

export const REMOVED_USER_LABEL = "Usuário removido";
/** A lista de pessoas da empresa não veio (sem acesso ou erro): não dá para afirmar que a pessoa saiu. */
export const UNKNOWN_NAME_LABEL = "Nome indisponível";

export type AuditChanges = Record<string, [unknown, unknown]>;

export interface AuditActorRef {
  actorId: string;
  actorKind: string;
  /** Se o servidor um dia mandar o nome junto, ele vale mais que a lista de membros. */
  actorName?: string | null;
}

/** Áreas da trilha: os recursos do controle de acesso e os que só a auditoria registra. */
export const AUDIT_RESOURCE_LABELS: Readonly<Record<string, string>> = {
  ...RESOURCE_LABELS,
  audit: "Auditoria",
  access_profiles: "Perfis de acesso",
  company_memberships: "Pessoas da empresa",
  company: "Empresa",
  company_settings: "Dados da empresa",
  session: "Sessão",
  auth: "Entrada no sistema",
  demo: "Dados de demonstração",
  report_reconciliation: "Conferência dos relatórios",
  // FIX-J2 (J2-D6): toda área que o servidor grava. Área nova sem nome aqui reprova `audit-resource-labels.test.ts`.
  report_exports: "Exportações de relatórios",
  report_schedules: "Envios agendados de relatórios",
  connection: "Assistentes de IA conectados",
  developer_api_keys: "Chaves de API",
  marketplace_stores: "Lojas dos marketplaces",
  marketplace_orders: "Pedidos dos marketplaces",
  marketplace_item_mappings: "Anúncios ligados a produtos",
  messaging_templates: "Modelos de mensagem do WhatsApp",
  sofia_extractions: "Documentos lidos pela Sofia",
  report_deliveries: "Entregas de relatórios por e-mail",
  report_definitions: "Relatórios montados pela empresa",
  report_saved_views: "Visões salvas de relatórios",
  agents: "Agentes da Sofia",
  "sofia-actions": "Ações da Sofia",
  knowledge: "Base de conhecimento",
  automations: "Automações",
  modules: "Módulos da empresa",
  limits: "Limites do plano",
  onboarding: "Primeiros passos",
  integration_health: "Situação das integrações",
  companies: "Empresas",
  company_establishments: "Estabelecimentos",
  user: "Usuário",
  contacts: "Contatos",
  conversations: "Conversas",
  whatsapp: "WhatsApp",
  parties: "Clientes e fornecedores",
  "health-score-settings": "Regras da saúde do cliente",
  projects: "Projetos",
  deals: "Oportunidades",
  opportunities: "Oportunidades",
  crm_opportunities: "Oportunidades",
  crm_pipelines: "Funis de vendas",
  crm_stages: "Etapas do funil",
  catalog_items: "Produtos e serviços",
  catalog_categories: "Categorias de produtos",
  catalog_price_adjustments: "Reajustes de preços",
  price_lists: "Tabelas de preço",
  sales_documents: "Vendas",
  sales_quotes: "Orçamentos",
  sales_contracts: "Contratos",
  sales_settings: "Configurações de vendas",
  salespeople: "Vendedores",
  commission_rules: "Regras de comissão",
  commission_payouts: "Pagamentos de comissão",
  finance: "Financeiro",
  "financial-documents": "Documentos financeiros",
  fin_documents: "Contas a receber e a pagar",
  fin_installments: "Parcelas",
  fin_settlements: "Baixas",
  fin_transfers: "Transferências entre contas",
  fin_renegotiations: "Renegociações",
  fin_recurrences: "Contas fixas",
  fin_document_attachments: "Anexos das contas",
  fin_categories: "Categorias financeiras",
  fin_cost_centers: "Centros de custo",
  fin_bank_accounts: "Contas bancárias",
  fin_dre_layouts: "Modelos de DRE",
  fin_settings: "Configurações do financeiro",
  fin_approval_policies: "Alçadas de aprovação",
  fin_payment_batches: "Pagamentos em lote",
  fin_payment_batch_items: "Itens do pagamento em lote",
  fin_dda_boletos: "Boletos do DDA",
  fin_dunning_policies: "Régua de cobrança",
  fin_dunning_messages: "Mensagens de cobrança",
  fin_reconciliations: "Conciliação bancária",
  fin_reconciliation_rules: "Regras de conciliação",
  fin_unapplied_payments: "Pagamentos sem conta vinculada",
  fin_pix_webhook_hooks: "Avisos de Pix recebido",
  pix_mandates: "Autorizações de Pix automático",
  card_acquirer_files: "Arquivos da operadora de cartão",
  card_reconciliation_matches: "Conciliação de cartões",
  fiscal_document: "Notas fiscais",
  fiscal_number_void: "Numeração inutilizada",
  fiscal_received_documents: "Notas recebidas",
  fiscal_manifest: "Manifestação do destinatário",
  fiscal_certificates: "Certificados digitais",
  fiscal_establishment_secrets: "Credenciais fiscais",
  fiscal_profile_versions: "Perfil fiscal",
  fiscal_company_tax_rules: "Regras de imposto da empresa",
  fiscal_operation_rules: "Regras por operação fiscal",
  fiscal_auto_issue_settings: "Emissão automática de notas",
  fiscal_auto_issue_pendings: "Notas pendentes de emissão automática",
  fiscal_batch_export: "Exportação de notas em lote",
  fiscal_delivery_settings: "Envio de notas aos clientes",
  fiscal_settlement_link: "Ligação da nota com o recebimento",
  fiscal_content_declaration: "Declaração de conteúdo",
  fiscal_gas_reading: "Leituras de gás",
  fiscal_gas_unit: "Unidades consumidoras de gás",
  fiscal_nfcom_product_profile: "Dados fiscais de telecomunicações",
  fiscal_nfcom_subscriber: "Assinantes de telecomunicações",
  transport_service: "Serviços de transporte",
  transport_carrier_settings: "Dados da transportadora",
  transport_driver: "Motoristas",
  transport_vehicle: "Veículos",
  inventory_stock_movements: "Movimentos de estoque",
  inventory_item_stock: "Saldo de estoque",
  inventory_locations: "Depósitos",
  inventory_lots: "Lotes",
  inventory_lot_expiry_alerts: "Avisos de validade",
  inventory_reservations: "Reservas de estoque",
  inventory_transfers: "Transferências entre depósitos",
  inventory_counts: "Contagens de estoque",
  inventory_blocks: "Bloqueios de estoque",
  inventory_bills_of_materials: "Fichas técnicas",
  inventory_settings: "Configurações do estoque",
  production_orders: "Ordens de produção",
  purchase_orders: "Pedidos de compra",
  purchase_quotations: "Cotações de compra",
  purchase_receipts: "Recebimentos de compra",
  purchase_returns: "Devoluções de compra",
  purchase_approval_rules: "Alçadas de compra",
  purchase_supplier_product_links: "Produtos ligados ao fornecedor",
  purchase_xml_entries: "Entradas por XML",
  pos_sales: "Vendas do caixa",
  pos_offline_sales: "Vendas do caixa sem internet",
  pos_devices: "Aparelhos do caixa",
  pos_terminals: "Terminais do caixa",
  pos_settings: "Configurações do caixa",
  pos_shift_events: "Turnos do caixa",
  pos_card_transactions: "Transações de cartão do caixa",
  "pos-audit": "Histórico do caixa",
  "pos-operators": "Operadores do caixa",
  "pos-returns": "Devoluções do caixa",
  "pos-suspended-sales": "Vendas suspensas do caixa",
  "pos-quotes": "Orçamentos do caixa",
  "pos-commissions": "Comissões do caixa",
  "pos-commission-rules": "Regras de comissão do caixa",
};

const ACTION_LABELS: Readonly<Record<string, string>> = {
  "record.create": "Criou",
  "record.update": "Alterou",
  "record.delete": "Excluiu",
  "company.settings.update": "Alterou os dados da empresa",
  "company.branch.change": "Mudou o ramo da empresa",
  "access.profile.create": "Criou um perfil de acesso",
  "access.profile.update": "Alterou um perfil de acesso",
  "access.profile.delete": "Excluiu um perfil de acesso",
  "access.member.assign": "Mudou o perfil de uma pessoa",
  "auth.login": "Entrou no sistema",
  "auth.logout": "Saiu do sistema",
  "session.company.switch": "Trocou de empresa",
  "demo.load": "Carregou dados de demonstração",
  "demo.remove": "Removeu os dados de demonstração",
  "audit.export": "Exportou a auditoria",
  "reports.reconciliation.ok": "Conferiu os relatórios",
  "reports.reconciliation.divergent": "Achou um relatório que não bate com a fonte",
  "reports.reconciliation.incomplete": "Não conseguiu conferir todos os relatórios",
  "reports.export.requested": "Pediu a exportação de um relatório",
  "reports.export.created": "Exportou um relatório",
  "reports.export.downloaded": "Baixou um relatório exportado",
  "reports.export.failed": "Não conseguiu exportar um relatório",
  "reports.export.expired": "Apagou um arquivo de relatório vencido",
  "reports.definition.created": "Criou um relatório",
  "reports.definition.updated": "Alterou um relatório",
  "reports.definition.shared": "Mudou quem vê um relatório",
  "reports.definition.archived": "Arquivou um relatório",
  "reports.view.created": "Salvou uma visão de relatório",
  "reports.view.updated": "Alterou uma visão de relatório",
  "reports.view.shared": "Mudou quem vê uma visão de relatório",
  "reports.view.archived": "Arquivou uma visão de relatório",
  "reports.schedule.created": "Criou um envio agendado",
  "reports.schedule.edited": "Alterou um envio agendado",
  "reports.schedule.authorized": "Autorizou um envio agendado",
  "reports.schedule.paused": "Pausou um envio agendado",
  "reports.schedule.resumed": "Retomou um envio agendado",
  "reports.schedule.closed": "Encerrou um envio agendado",
  "reports.schedule.suspended": "Suspendeu um envio agendado",
  "reports.delivery.reserved": "Começou a entrega de um relatório",
  "reports.delivery.sent": "Enviou um relatório por e-mail",
  "reports.delivery.skipped": "Pulou a entrega de um relatório",
  "reports.delivery.failed": "Não conseguiu entregar um relatório",
  "reports.delivery.uncertain": "Ficou sem a confirmação da entrega de um relatório",
};

const FIELD_LABELS: Readonly<Record<string, string>> = {
  amount: "Valor",
  amountCents: "Valor",
  amount_cents: "Valor",
  value: "Valor",
  valor: "Valor",
  total: "Total",
  price: "Preço",
  priceCents: "Preço",
  unitPrice: "Preço unitário",
  cost: "Custo",
  name: "Nome",
  nome: "Nome",
  status: "Situação",
  description: "Descrição",
  notes: "Observações",
  email: "E-mail",
  phone: "Telefone",
  document: "CPF/CNPJ",
  cpfCnpj: "CPF/CNPJ",
  category: "Categoria",
  quantity: "Quantidade",
  sku: "Código",
  dueDate: "Vencimento",
  paidAt: "Pago em",
  issueDate: "Emissão",
  costCenterId: "Centro de custo",
  bankAccountId: "Conta bancária",
  businessBranch: "Ramo",
  profileId: "Perfil de acesso",
};

const MONEY_FIELDS = new Set(["amount", "value", "valor", "total", "price", "unitPrice", "cost"]);
const CENTS_PATTERN = /(?:Cents|_cents)$/u;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/u;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/u;

const money = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });

/** "01/12/2026 12:04" no fuso da empresa (o mesmo dia que o servidor usa nos filtros); texto que não é data sai como veio. */
export const formatAuditDateTime = (iso: string, zone: InstantZone): string => formatInstant(iso, zone, "data-hora", iso);

export function formatRelativeTime(iso: string, zone: InstantZone, now: Date = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const seconds = Math.max(0, Math.floor((now.getTime() - date.getTime()) / 1000));
  if (seconds < 60) return "agora há pouco";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `há ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `há ${hours} h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return days === 1 ? "há 1 dia" : `há ${days} dias`;
  return formatInstant(iso, zone, "data");
}

export function fieldLabel(key: string): string {
  return FIELD_LABELS[key] ?? key;
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return null;
}

export function formatAuditValue(key: string, value: unknown, zone: InstantZone): string {
  if (value === null || value === undefined || value === "") return "vazio";
  if (typeof value === "boolean") return value ? "sim" : "não";
  const cents = CENTS_PATTERN.test(key);
  if (cents || MONEY_FIELDS.has(key)) {
    const amount = asNumber(value);
    if (amount !== null) return money.format(cents ? amount / 100 : amount);
  }
  if (typeof value === "string") {
    const dateOnly = DATE_ONLY.exec(value);
    if (dateOnly) return `${dateOnly[3]}/${dateOnly[2]}/${dateOnly[1]}`;
    if (DATE_TIME.test(value)) return formatAuditDateTime(value, zone);
    return value;
  }
  if (typeof value === "number") return value.toLocaleString("pt-BR");
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function describeChange(key: string, [before, after]: [unknown, unknown], zone: InstantZone): string {
  return `${fieldLabel(key)} de ${formatAuditValue(key, before, zone)} para ${formatAuditValue(key, after, zone)}`;
}

export function describeChanges(changes: AuditChanges | null | undefined, zone: InstantZone): string[] {
  if (!changes) return [];
  return Object.entries(changes).map(([key, pair]) => describeChange(key, pair, zone));
}

/** Trilha gravada antes do corte do financeiro antigo (F3-C5): o cadastro se chama hoje `fin_...`, e o nome na tela é o de hoje. */
const currentResource = (resource: string) => (resource.startsWith("finance-") ? resource.replace("finance-", "fin_").replaceAll("-", "_") : resource);

export function resourceLabel(resource: string): string {
  const name = Object.hasOwn(AUDIT_RESOURCE_LABELS, resource) ? resource : currentResource(resource);
  return Object.hasOwn(AUDIT_RESOURCE_LABELS, name) ? AUDIT_RESOURCE_LABELS[name]! : resource;
}

export function actionLabel(action: string): string {
  if (ACTION_LABELS[action]) return ACTION_LABELS[action];
  if (action.startsWith("auth.totp.")) return "Mudou a verificação em duas etapas";
  return action;
}

export function resolveActorName(actor: AuditActorRef, names: ReadonlyMap<string, string> | null): string {
  const given = actor.actorName?.trim();
  if (given) return given;
  if (actor.actorKind === "system") return "Sistema";
  if (actor.actorKind === "agent") return "Sofia (assistente)";
  if (!names) return UNKNOWN_NAME_LABEL;
  return names.get(actor.actorId) ?? REMOVED_USER_LABEL;
}

const AI_NAME_MAX = 40;

/**
 * SEG2-8: o nome da IA é texto de terceiros. Vai sempre entre aspas, sem quebra de linha, aspas ou sinais invisíveis e com tamanho máximo,
 * para que um nome como "Sistema, autorizada por Dono" não se passe pelo resto da frase.
 */
export function quotedAiName(name: string): string {
  const clean = name.normalize("NFKC").replace(/["'`´«»‘-‟]/gu, "").replace(/[\p{C}\p{Z}]+/gu, " ").trim();
  if (!clean) return "sem nome";
  const letters = [...clean];
  return letters.length > AI_NAME_MAX ? `“${letters.slice(0, AI_NAME_MAX).join("").trimEnd()}…”` : `“${clean}”`;
}

/** SEG-K3-4: quem fez, para a lista e o detalhe. O nome da IA é o que ela informou ao se conectar. */
export function auditAuthor(event: { via?: { clientName: string } }, person: string): string {
  return event.via ? `feito pela IA ${quotedAiName(event.via.clientName)}, autorizada por ${person}` : person;
}

/** Quem fez, como começo de frase: "A IA “Assistente” (autorizada por Ana) alterou…". */
export function auditSubject(event: { via?: { clientName: string } }, person: string): string {
  return event.via ? `A IA ${quotedAiName(event.via.clientName)} (autorizada por ${person})` : person;
}

/** Frase do histórico de um registro: "Ana alterou Valor de R$ 100,00 para R$ 120,00". */
export function historySentence(
  event: { action: string; summary: string; changes: AuditChanges | null },
  who: string,
  zone: InstantZone,
): string {
  switch (event.action) {
    case "record.create":
      return `${who} criou o registro`;
    case "record.delete":
      return `${who} excluiu o registro`;
    case "record.update": {
      const changes = describeChanges(event.changes, zone);
      return changes.length > 0 ? `${who} alterou ${changes.join("; ")}` : `${who} alterou o registro`;
    }
    default:
      return `${who}: ${event.summary}`;
  }
}
