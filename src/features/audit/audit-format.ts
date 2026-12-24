import { RESOURCE_LABELS } from "@/pages/settings/access-profiles-model";

/**
 * F1-D4 — como a trilha de auditoria aparece para um dono leigo: nomes de áreas, ações e campos em
 * português, valores em reais, datas no horário de Brasília e o nome de quem fez (nunca o id).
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

/** Brasil sem horário de verão desde 2019: o mesmo -03:00 que o servidor usa nos filtros. */
const BRASILIA_OFFSET_MS = 3 * 60 * 60 * 1000;

function brasilia(date: Date) {
  const shifted = new Date(date.getTime() - BRASILIA_OFFSET_MS);
  const pad = (value: number) => String(value).padStart(2, "0");
  return {
    date: `${pad(shifted.getUTCDate())}/${pad(shifted.getUTCMonth() + 1)}/${shifted.getUTCFullYear()}`,
    time: `${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}`,
  };
}

export function formatAuditDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const parts = brasilia(date);
  return `${parts.date} ${parts.time}`;
}

export function formatRelativeTime(iso: string, now: Date = new Date()): string {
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
  return brasilia(date).date;
}

export function fieldLabel(key: string): string {
  return FIELD_LABELS[key] ?? key;
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return null;
}

export function formatAuditValue(key: string, value: unknown): string {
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
    if (DATE_TIME.test(value)) return formatAuditDateTime(value);
    return value;
  }
  if (typeof value === "number") return value.toLocaleString("pt-BR");
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function describeChange(key: string, [before, after]: [unknown, unknown]): string {
  return `${fieldLabel(key)} de ${formatAuditValue(key, before)} para ${formatAuditValue(key, after)}`;
}

export function describeChanges(changes: AuditChanges | null | undefined): string[] {
  if (!changes) return [];
  return Object.entries(changes).map(([key, pair]) => describeChange(key, pair));
}

export function resourceLabel(resource: string): string {
  return AUDIT_RESOURCE_LABELS[resource] ?? resource;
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
): string {
  switch (event.action) {
    case "record.create":
      return `${who} criou o registro`;
    case "record.delete":
      return `${who} excluiu o registro`;
    case "record.update": {
      const changes = describeChanges(event.changes);
      return changes.length > 0 ? `${who} alterou ${changes.join("; ")}` : `${who} alterou o registro`;
    }
    default:
      return `${who}: ${event.summary}`;
  }
}
