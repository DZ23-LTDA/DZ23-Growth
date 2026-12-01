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

const DATE_TIME = new Intl.DateTimeFormat("pt-BR", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

export function describeLastTest(connection: IntegrationConnectionSnapshot | null | undefined): string {
  if (connection?.status === "pending_verification") return "Aguardando verificação";
  if (!connection?.lastTest) return "Nunca testada";
  const at = Date.parse(connection.lastTest.at);
  const when = Number.isNaN(at) ? "Data desconhecida" : DATE_TIME.format(new Date(at));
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

export interface ProviderIntegrationCard {
  id: string;
  name: string;
  provider: string;
  description: string;
  /** Provedor pago/privado: sem a credencial plugada, fica "Pronto, aguardando credencial". */
  requiresCredential: boolean;
}

/** O que o backend devolve (index-rates/index.ts → indexRatesIntegrationStatus; credit/index.ts → creditCheckIntegrationStatus). */
export interface ProviderIntegrationServerStatus {
  id: string;
  provider: string;
  mode: ProviderIntegrationMode;
}

export const PROVIDER_INTEGRATION_CARDS: readonly ProviderIntegrationCard[] = [
  {
    id: "indices-reajuste",
    name: "Índices de reajuste (Banco Central)",
    provider: "Banco Central do Brasil — SGS",
    description:
      "IPCA, IGP-M e INPC mensais para o reajuste de contratos recorrentes. Serviço público, sem credencial. Mês ainda não publicado adia o reajuste com aviso; nunca vira zero.",
    requiresCredential: false,
  },
  // F2-B5: provedor pago; sem a credencial plugada pela dona fica "Pronto, aguardando credencial".
  {
    id: "consulta-credito",
    name: "Consulta de crédito (Serasa)",
    provider: "Serasa Experian — Relatório Avançado PF/PJ",
    description:
      "Score, negativações, protestos, ações e falência do cliente ou fornecedor, com recomendação de aprovar, analisar ou recusar. Consulta paga: nada é cobrado sem você confirmar o custo, e uma consulta de menos de 30 dias é reaproveitada.",
    requiresCredential: true,
  },
];

export const PROVIDER_INTEGRATION_MODE_LABELS: Record<ProviderIntegrationMode, string> = {
  real: "Pronto",
  simulador: "Simulador local (só teste)",
  sem_credencial: "Pronto, aguardando credencial",
  desligado: "Desligado",
};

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
