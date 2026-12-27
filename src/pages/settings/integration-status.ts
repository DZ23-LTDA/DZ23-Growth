import { NOT_CONNECTED } from "@/lib/integration-texts";
import { formatInstant, type InstantZone } from "@/lib/instante";
import type { IntegrationScope, IntegrationStatus } from "@/types/integrations";

type ManagedConnectionStatus = "connected" | "pending_verification" | "error";
type OAuthConnectionStatus = "connected" | "expired" | "error";

export function resolveIntegrationDetailStatus(input: {
  selfService: boolean;
  oauthSelfService: boolean;
  managedStatus?: ManagedConnectionStatus;
  oauthStatus?: OAuthConnectionStatus;
  legacyStatus?: IntegrationStatus;
}): IntegrationStatus {
  if (input.selfService) {
    if (input.managedStatus === "connected") return "connected";
    if (input.managedStatus === "pending_verification") return "connecting";
    if (input.managedStatus === "error") return "error";
    return "not_connected";
  }

  if (input.oauthSelfService) return input.oauthStatus ?? "not_connected";
  return input.legacyStatus ?? "not_connected";
}

// F1-B6 (A18): estados claros. Regra fixa "nada anunciado sem funcionar":
// só o servidor pode dizer que uma integração está conectada, e só um teste
// recente bem-sucedido a faz aparecer como funcionando.
export const INTEGRATION_STATES = [
  "catalogo",
  "sandbox",
  "conectada",
  "saudavel",
  "com_erro",
  "homologada",
] as const;

export type IntegrationState = (typeof INTEGRATION_STATES)[number];

export const INTEGRATION_STATE_LABELS: Record<IntegrationState, string> = {
  catalogo: "Disponível para conectar",
  sandbox: "Em teste",
  conectada: "Conectada",
  saudavel: "Funcionando",
  com_erro: "Com erro",
  homologada: "Homologada",
};

export const INTEGRATION_STATE_DESCRIPTIONS: Record<IntegrationState, string> = {
  catalogo: "Ainda não conectada nesta empresa.",
  sandbox: "Ainda não confirmada pelo servidor. Termine a verificação para usar de verdade.",
  conectada: "Conectada, mas sem teste recente. Faça um teste para confirmar que funciona.",
  saudavel: "Conectada e testada com sucesso nas últimas 24 horas.",
  com_erro: "O último teste falhou ou o acesso expirou. Reconecte ou revise a credencial.",
  homologada: "Homologada pelo DZ23 e testada com sucesso nas últimas 24 horas.",
};

/** Janela em que um teste bem-sucedido ainda prova que a integração funciona. */
export const HEALTHY_TEST_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface IntegrationConnectionSnapshot {
  /** "navegador" = armazenamento local de demonstração; nunca prova conexão real. */
  source: "servidor" | "navegador";
  status:
    | IntegrationStatus
    | ManagedConnectionStatus
    | OAuthConnectionStatus
    | "pending_verification";
  environment?: "sandbox" | "producao";
  lastTest?: { at: string; ok: boolean };
  homologatedAt?: string;
}

function hasRecentSuccessfulTest(
  lastTest: IntegrationConnectionSnapshot["lastTest"],
  now: Date,
): boolean {
  if (!lastTest?.ok) return false;
  const at = Date.parse(lastTest.at);
  if (Number.isNaN(at)) return false;
  const age = now.getTime() - at;
  return age >= 0 && age <= HEALTHY_TEST_WINDOW_MS;
}

export function integrationState(
  connection: IntegrationConnectionSnapshot | null | undefined,
  now: Date = new Date(),
): IntegrationState {
  if (!connection || connection.status === "not_connected") return "catalogo";
  if (connection.source !== "servidor" || connection.environment === "sandbox") return "sandbox";
  if (
    connection.status === "error"
    || connection.status === "expired"
    || connection.status === "requires_reconnect"
  ) return "com_erro";
  if (connection.status !== "connected") return "sandbox";
  if (connection.lastTest && !connection.lastTest.ok) return "com_erro";
  if (!hasRecentSuccessfulTest(connection.lastTest, now)) return "conectada";
  return connection.homologatedAt ? "homologada" : "saudavel";
}

/** Funciona de verdade: pode ser anunciada como tal. */
export function isIntegrationWorking(state: IntegrationState): boolean {
  return state === "saudavel" || state === "homologada";
}

/** A empresa já mexeu nela: aparece na seção de cima, com o estado honesto. */
export function isIntegrationInUse(state: IntegrationState): boolean {
  return state !== "catalogo";
}

export function selfServiceSnapshot(dto: {
  status: ManagedConnectionStatus;
  lastTestedAt?: string;
}): IntegrationConnectionSnapshot {
  // Em "pending_verification" a data é de quando a credencial foi salva, não de um teste.
  const tested = dto.status !== "pending_verification" && dto.lastTestedAt;
  return {
    source: "servidor",
    status: dto.status,
    ...(tested ? { lastTest: { at: dto.lastTestedAt as string, ok: dto.status === "connected" } } : {}),
  };
}

/**
 * F1-FIX1: `updatedAt` é a última troca de token, não um teste. Só um campo REAL de teste
 * (`lastTestedAt`, quando o servidor mandar) vira último teste; sem ele, conectada é "Conectada".
 */
export function oauthSnapshot(dto: {
  status: OAuthConnectionStatus;
  updatedAt?: string;
  lastTestedAt?: string;
}): IntegrationConnectionSnapshot {
  return {
    source: "servidor",
    status: dto.status,
    ...(dto.lastTestedAt ? { lastTest: { at: dto.lastTestedAt, ok: dto.status === "connected" } } : {}),
  };
}

export function localSnapshot(
  connection: { status: IntegrationStatus; lastSyncAt?: string } | undefined,
): IntegrationConnectionSnapshot | undefined {
  if (!connection) return undefined;
  return { source: "navegador", status: connection.status };
}

export function describeLastTest(connection: IntegrationConnectionSnapshot | null | undefined, zone: InstantZone): string {
  if (connection?.status === "pending_verification") return "Aguardando verificação";
  if (!connection?.lastTest) return "Nunca testada";
  const when = formatInstant(connection.lastTest.at, zone, "curto", "Data desconhecida");
  return `${when} · ${connection.lastTest.ok ? "sucesso" : "falhou"}`;
}

const SCOPE_LABELS: Record<IntegrationScope, string> = {
  company: "Esta empresa",
  tenant: "Todas as empresas da conta",
  platform: "Gerenciada pelo DZ23",
};

export function describeScope(scope: IntegrationScope | undefined): string {
  return scope ? SCOPE_LABELS[scope] : "Não informado";
}

export function describeConnectedBy(connectedBy: string | undefined): string {
  return connectedBy?.trim() ? connectedBy.trim() : "Sem registro";
}

// F2-D2: integrações de PROVEDOR da plataforma (porta + adaptador + simulador local + teste de
// contrato). Não são conectadas pela empresa: o servidor diz em que modo o provedor está, e só
// ele. Sem essa informação, nada aparece como pronto ("nada anunciado sem funcionar").
export type ProviderIntegrationMode = "real" | "simulador" | "sem_credencial" | "desligado";

export type ProviderIntegrationGroup = "financeiro" | "cadastros" | "mensagens";

export interface ProviderIntegrationCard {
  id: string;
  name: string;
  provider: string;
  description: string;
  /** Provedor pago/privado: sem a credencial plugada, fica "Ainda não conectado". */
  requiresCredential: boolean;
  /** F3-F1: grupo do cartão de saúde. */
  group: ProviderIntegrationGroup;
}

/** O que o backend devolve (index-rates/index.ts → indexRatesIntegrationStatus; credit/index.ts → creditCheckIntegrationStatus). */
export interface ProviderIntegrationServerStatus {
  id: string;
  provider: string;
  mode: ProviderIntegrationMode;
}

/**
 * F3-F1: RESERVA. Os cartões de provedor vêm do servidor (GET /api/integrations/providers); esta lista
 * só aparece quando o servidor não responde, marcada "Não confirmado" e sem anunciar nada como pronto.
 * A ordem é a mesma do servidor (backend/api/src/integrations/health/index.ts).
 */
export const PROVIDER_INTEGRATION_CARDS: readonly ProviderIntegrationCard[] = [
  {
    id: "open-finance",
    name: "Open Finance (extratos dos bancos)",
    provider: "Agregador de Open Finance",
    description: "Traz o extrato das contas bancárias da empresa sozinho, para a conciliação. Sem o agregador, importe o extrato em OFX ou CSV.",
    requiresCredential: true,
    group: "financeiro",
  },
  {
    id: "pix-bcb",
    name: "Pix (padrão do Banco Central)",
    provider: "PSP da empresa — API Pix do Banco Central",
    description: "Pix cobrança, Pix com vencimento e Pix Automático, com baixa sozinha quando o cliente paga.",
    requiresCredential: true,
    group: "financeiro",
  },
  {
    id: "parceiro-cobranca",
    name: "Boleto e cobrança (parceiro)",
    provider: "Parceiro regulado de cobrança",
    description: "Boleto híbrido com Pix e pagamento de contas em lote pela subconta da empresa no parceiro.",
    requiresCredential: true,
    group: "financeiro",
  },
  {
    id: "cartao-stripe",
    name: "Cartão em até 12x (Stripe)",
    provider: "Stripe — conta conectada da empresa",
    description: "Link de pagamento por cartão de crédito em até 12 vezes, na conta Stripe da própria empresa.",
    requiresCredential: true,
    group: "financeiro",
  },
  {
    id: "email",
    name: "E-mail",
    provider: "Resend ou SMTP da empresa",
    description: "Canal de e-mail da régua de cobrança.",
    requiresCredential: true,
    group: "mensagens",
  },
  {
    id: "sms",
    name: "SMS",
    provider: "Provedor de SMS",
    description: "Canal de SMS da régua de cobrança.",
    requiresCredential: true,
    group: "mensagens",
  },
  {
    id: "whatsapp",
    name: "WhatsApp",
    provider: "WhatsApp da empresa",
    description: "Canal de WhatsApp da régua de cobrança.",
    requiresCredential: true,
    group: "mensagens",
  },
  {
    id: "indices-reajuste",
    name: "Índices de reajuste (Banco Central)",
    provider: "Banco Central do Brasil — SGS",
    description:
      "IPCA, IGP-M e INPC mensais para o reajuste de contratos recorrentes. Serviço público, sem credencial. Mês ainda não publicado adia o reajuste com aviso; nunca vira zero.",
    requiresCredential: false,
    group: "cadastros",
  },
  // F2-B5: provedor pago; sem a credencial plugada pela dona fica "Ainda não conectado".
  {
    id: "consulta-credito",
    name: "Consulta de crédito (Serasa)",
    provider: "Serasa Experian — Relatório Avançado PF/PJ",
    description:
      "Score, negativações, protestos, ações e falência do cliente ou fornecedor, com recomendação de aprovar, analisar ou recusar. Consulta paga: nada é cobrado sem você confirmar o custo, e uma consulta de menos de 30 dias é reaproveitada.",
    requiresCredential: true,
    group: "cadastros",
  },
  {
    id: "rotinas-financeiro",
    name: "Rotinas automáticas do financeiro",
    provider: "Worker do financeiro do DZ23",
    description: "Recorrências, extratos automáticos, DDA e régua de cobrança que rodam sozinhos.",
    requiresCredential: false,
    group: "financeiro",
  },
];

export const PROVIDER_STATUS_CARD_ORDER: readonly string[] = PROVIDER_INTEGRATION_CARDS.map((card) => card.id);

export const PROVIDER_INTEGRATION_MODE_LABELS: Record<ProviderIntegrationMode, string> = {
  real: "Conectado, ainda não testado",
  simulador: "Simulador local (só teste)",
  sem_credencial: NOT_CONNECTED,
  desligado: "Desligado",
};

/** "Conectado" sem ressalva só depois do primeiro uso certo registrado pelo servidor. */
export function providerModeLabel(mode: ProviderIntegrationMode, lastSuccessAt: string | null | undefined): string {
  return mode === "real" && lastSuccessAt ? "Conectado" : PROVIDER_INTEGRATION_MODE_LABELS[mode];
}

export function providerIntegrationCard(id: string): ProviderIntegrationCard | undefined {
  return PROVIDER_INTEGRATION_CARDS.find((card) => card.id === id);
}

export function providerIntegrationMode(
  card: ProviderIntegrationCard,
  server: ProviderIntegrationServerStatus | null | undefined,
): ProviderIntegrationMode {
  if (!server || server.id !== card.id) return card.requiresCredential ? "sem_credencial" : "desligado";
  return server.mode;
}

// F3-F1 (item 27 da F2): cartão de saúde dos provedores ---------------------------------------------

export type ProviderHealthStatus = "ok" | "degradado" | "falha" | "nao_configurado";

export interface ProviderHealthResult {
  status: ProviderHealthStatus;
  checkedAt: string;
  latencyMs: number | null;
  message: string;
}

/** Um cartão como o servidor devolve (GET /api/integrations/providers). */
export interface ProviderStatusCard {
  id: string;
  name: string;
  group: ProviderIntegrationGroup;
  mode: ProviderIntegrationMode;
  health: ProviderHealthResult | null;
  lastSuccessAt: string | null;
  nextAction: string | null;
}

/** `confirmed: false` = reserva local (o servidor não respondeu); nunca anuncia pronto. */
export type ResolvedProviderStatusCard = ProviderStatusCard & { confirmed: boolean };

export const PROVIDER_HEALTH_LABELS: Record<ProviderHealthStatus, string> = {
  ok: "Funcionando",
  degradado: "Lento ou instável",
  falha: "Fora do ar",
  nao_configurado: "Aguardando configuração",
};

export const PROVIDER_NOT_CHECKED_LABEL = "Ainda não verificado";
export const PROVIDER_UNCONFIRMED_LABEL = "Não confirmado";

export function providerHealthLabel(health: ProviderHealthResult | null | undefined): string {
  return health ? PROVIDER_HEALTH_LABELS[health.status] : PROVIDER_NOT_CHECKED_LABEL;
}

/** "há 5 minutos" a partir do instante da verificação. */
export function describeCheckedAgo(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return "Nunca verificado";
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "Data desconhecida";
  const minutes = Math.floor(Math.max(0, now.getTime() - at) / 60_000);
  if (minutes < 1) return "há menos de 1 minuto";
  if (minutes < 60) return minutes === 1 ? "há 1 minuto" : `há ${minutes} minutos`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours === 1 ? "há 1 hora" : `há ${hours} horas`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "há 1 dia" : `há ${days} dias`;
}

/** Data e hora "DD/MM/AAAA HH:MM" no fuso da empresa. */
export function formatProviderDateTime(iso: string | null | undefined, zone: InstantZone): string | null {
  return formatInstant(iso, zone, "data-hora", "") || null;
}

/**
 * Lista do servidor (confirmada); sem ela, a reserva fixa marcada "não confirmado": modo que não
 * promete nada (não conectado ou desligado) e saúde não verificada.
 */
export function resolveProviderStatusCards(server: readonly ProviderStatusCard[] | null | undefined): ResolvedProviderStatusCard[] {
  if (server) return server.map((card) => ({ ...card, confirmed: true }));
  return PROVIDER_INTEGRATION_CARDS.map((card) => ({
    id: card.id,
    name: card.name,
    group: card.group,
    mode: providerIntegrationMode(card, null),
    health: null,
    lastSuccessAt: null,
    nextAction: null,
    confirmed: false,
  }));
}
