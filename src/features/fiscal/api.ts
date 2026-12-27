/**
 * F4-I1 — lista das notas fiscais no domínio novo (`/api/fiscal/v2/*`, F4-D4, M7, G1).
 *
 * Só leitura HTTP; quem decide o acesso, o estado da nota e os totalizadores é o servidor. Dinheiro em centavos
 * inteiros (`*Cents`), datas `AAAA-MM-DD`. O navegador não calcula imposto nem total fiscal.
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

import type { FiscalDocumentModel } from "../../../backend/shared/src/fiscal-document-models";

export type { FiscalDocumentModel };

/** Estados canônicos da nota (o servidor traduz o que o emissor disse para estes). */
export const FISCAL_STATUSES = [
  "rascunho",
  "enviando",
  "processando",
  "autorizada",
  "rejeitada",
  "denegada",
  "cancelamento_pendente",
  "cancelada",
  "erro_envio",
  "situacao_incerta",
  "em_contingencia",
] as const;
/** O último pedido ao emissor sobre a nota (cancelar, corrigir, inutilizar, manifestar). `nao_saiu` e `incerto` são pendência de quem pediu. */
export interface FiscalEventSending {
  action: "cancelar" | "corrigir" | "inutilizar" | "manifestar";
  state: "enviando" | "enviado" | "nao_saiu" | "incerto";
  code: string | null;
  since: string;
  responsibleId: string;
}

export type FiscalStatus = (typeof FISCAL_STATUSES)[number];

export type FiscalEnvironment = "simulacao" | "homologacao" | "producao";

export interface FiscalRejection {
  code: string;
  message: string;
}

/** Nota fiscal v2 como o servidor devolve (só o que a lista usa). */
export interface FiscalDocument {
  id: string;
  establishmentId: string;
  /** Fuso do estabelecimento da nota (FIX-F6-FINAL): a hora dela é a de lá. */
  timeZone?: string | null;
  providerId: string;
  environment: FiscalEnvironment;
  type: FiscalDocumentModel;
  origin: { kind: string; id: string };
  attempt: number;
  reference: string;
  status: FiscalStatus;
  accessKey: string | null;
  number: string | null;
  series: string | null;
  protocol: string | null;
  authorizedAt: string | null;
  /** Data do fato gerador (AAAA-MM-DD, no fuso do estabelecimento). */
  factDate: string;
  totals: { documentCents: number; withheldCents: number; expectedNetCents: number };
  recipientPartyId: string | null;
  rejection: FiscalRejection | null;
  /** Só simulação e homologação deixam isto falso: a nota nunca vale como nota fiscal. */
  legallyValid: boolean;
  createdAt: string;
  updatedAt: string;
  /** IBS e CBS destacados na nota, do snapshot do cálculo (centavos); `null` = nada destacado; ausente = o servidor não informou. */
  reformTaxes?: FiscalReformTaxes | null;
}

export interface FiscalReformTaxes {
  ibsCents: number;
  cbsCents: number;
}

export type FiscalStatusGroup = "pendentes" | "autorizadas" | "canceladas" | "rejeitadas";

/** Totalizadores do período, calculados pelo servidor com os mesmos filtros da lista (menos o estado). */
export interface FiscalCounters {
  pendentes: number;
  autorizadas: number;
  canceladas: number;
  rejeitadas: number;
  /** Valor (centavos) de cada grupo e o total do período; `null` = o servidor não informou (a tela não soma nada). */
  amountsCents: Record<FiscalStatusGroup | "total", number> | null;
  /** IBS e CBS destacados nas notas de TODOS os filtros (inclusive o estado); `null` = o servidor não informou. */
  reformTaxesCents: FiscalReformTaxes | null;
  /** O ÚNICO ambiente somado nestes contadores (o servidor nunca mistura ambientes); `null`/ausente = sem nota ou não informado. */
  environment?: FiscalEnvironment | null;
  /** Ambientes com nota nos filtros que ficaram fora dos contadores. */
  otherEnvironments?: FiscalEnvironment[];
}

export interface FiscalDocumentsPage {
  items: FiscalDocument[];
  /** Notas que batem com TODOS os filtros (inclusive o estado). */
  total: number;
  counters: FiscalCounters;
}

export interface FiscalListParams {
  from?: string;
  to?: string;
  type?: FiscalDocumentModel;
  /** Vários modelos de uma vez (a aba "Serviço (NFS-e)" = NFS-e municipal e Nacional). */
  types?: FiscalDocumentModel[];
  status?: FiscalStatus;
  establishmentId?: string;
  recipientPartyId?: string;
  search?: string;
  /** Só as notas deste ambiente (lista e contadores). */
  environment?: FiscalEnvironment;
  /** FIX-O9 (f): só as notas desta operação de origem (originId exige originKind). */
  originKind?: string;
  originId?: string;
  limit: number;
  offset: number;
}

/** O que a nota deste modelo aceita, pelo emissor que atende o modelo no estabelecimento (o servidor decide). */
export interface FiscalModelActions {
  cancel: boolean;
  correctionLetter: boolean;
  voidNumbers: boolean;
  pdf: boolean;
  eventXml: boolean;
  /** F4-E4: a nota deste modelo pode ser devolvida (NF-e e NFC-e; a devolução sai em NF-e pelo emissor que atende NF-e). */
  returnNote?: boolean;
  /** F4-E4: a nota deste modelo pode receber NF-e complementar (só NF-e). */
  complementary?: boolean;
  /** FIX-O9 (g): comprovante de entrega (110180) e o cancelamento dele (110181) — CT-e e CT-e Simplificado, se o emissor oferece. */
  deliveryProof?: boolean;
  cancelDeliveryProof?: boolean;
  /** FIX-O9 (g): encerrar, incluir condutor e incluir DF-e no MDF-e, se o emissor oferece. Ausente = não oferece (a tela não adivinha). */
  close?: boolean;
  includeDriver?: boolean;
  includeDfe?: boolean;
}

export interface FiscalModelItem {
  model: FiscalDocumentModel;
  label: string;
  engine: "open_notas_br" | "sem_motor";
  availability: "disponivel" | "emissor_desligado" | "emissor_sem_o_modelo" | "ainda_nao_disponivel";
  placement: "principal" | "mais" | "outros" | null;
  /** Emissor que atende o modelo (null = modelo sem motor). */
  issuer?: { id: string; label: string; simulated: boolean } | null;
  actions?: FiscalModelActions | null;
  /** O que o emissor diz que faz neste modelo; só a contingência é lida na tela (vazia = o emissor não oferece). */
  capabilities?: { contingency: Array<"svc" | "epec" | "offline"> } | null;
}

/** Catálogo de modelos da empresa (`GET /api/fiscal/v2/models`): ramo, abas principais, "mais tipos" e emissor. */
export interface FiscalModelsInfo {
  branch: string | null;
  subtype: string | null;
  primary: FiscalDocumentModel[];
  more: FiscalDocumentModel[];
  items: FiscalModelItem[];
  provider: {
    id: string;
    mode: "desligado" | "simulador" | "real";
    simulated: boolean;
    /** F7-ON-AUTO: o emissor da empresa, ligado sozinho pelo DZ23. `null` ou ausente: o servidor não conseguiu conferir. */
    setup?: {
      status: "pronto" | "preparando" | "demorando" | "falhou" | "atencao" | "desligado";
      /** Só em `atencao`: a conexão que parou é da própria empresa ou foi ligada pelo DZ23. */
      attention?: "propria" | "dz23" | null;
      production: { status: "liberada" | "falta" | "aguardando_liberacao" | "nao_conferida"; checkedAt?: string | null; released: string[]; missing: string[] };
    } | null;
  };
  notice: string | null;
}

/** Por onde o estabelecimento emite: reserva (Focus NFe) desligada, para todos os modelos (`null`) ou só para alguns. */
export interface ReserveChoice {
  fiscalProviderOverride: "focus_nfe" | null;
  fiscalProviderModels: string[] | null;
}

export interface FiscalEstablishment {
  id: string;
  name: string;
  isHeadOffice: boolean;
  active: boolean;
  /** Fuso IANA do estabelecimento: o dia e a hora dos documentos dele. */
  timeZone?: string | null;
  /** O que falta no cadastro para emitir por este estabelecimento (vazio = completo). */
  missingFiscalData: string[];
}

/** Alerta de vencimento que o servidor já gravou (30, 15, 7 ou 1 dia; um por limiar). */
export interface FiscalCertificateExpiryAlert {
  thresholdDays: number;
  notAfter: string;
  createdAt: string;
}

export interface FiscalCertificateStatus {
  establishmentId: string;
  certificate: object | null;
  expired: boolean;
  /** Dias inteiros até vencer (negativo = vencido), contados pelo servidor; `null` sem certificado. */
  daysToExpire?: number | null;
  /** F4-I7: os avisos de vencimento já gerados para o certificado atual. */
  expiryAlerts?: FiscalCertificateExpiryAlert[];
}

/** Contadores das notas recebidas, como o servidor conta: NF-e a manifestar e as que vencem em até 7 dias. */
export interface ReceivedCounters {
  toManifest: number;
  dueIn7Days: number;
}

export type FiscalFileKind = "xml_autorizado" | "xml_evento" | "xml_recebido" | "pdf";

export interface FiscalFileMeta {
  id: string;
  kind: FiscalFileKind;
}

export interface FiscalDownloadLink {
  url: string;
  expiresInSeconds: number;
}

export function unwrap<T>(raw: unknown): T {
  if (raw && typeof raw === "object" && "success" in raw && "data" in raw) return (raw as { data: T }).data;
  return raw as T;
}

/** Maior página que as listas de cadastro do servidor aceitam (`limit` até 100). */
export const CADASTRO_PAGE_SIZE = 100;

/**
 * FIX-O9 (16): lê TODAS as páginas de uma lista paginada do servidor (`limit`/`offset` + `total`). O cadastro inteiro é o que a
 * tela precisa (o 101º perfil não pode parecer "não configurado"); página vazia encerra (total incoerente não vira laço sem fim).
 */
export async function collectAllPages<T>(fetchPage: (offset: number, limit: number) => Promise<{ items: T[]; total: number }>): Promise<T[]> {
  const all: T[] = [];
  for (;;) {
    const page = await fetchPage(all.length, CADASTRO_PAGE_SIZE);
    all.push(...page.items);
    if (page.items.length === 0 || all.length >= page.total) return all;
  }
}
const enc = (value: string) => encodeURIComponent(value);

function clean(query: object): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(query) as Array<[string, unknown]>) {
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value)) {
      if (value.length > 0) out[key] = value.join(",");
      continue;
    }
    out[key] = value as string | number;
  }
  return out;
}

const NO_COUNTERS: FiscalCounters = { pendentes: 0, autorizadas: 0, canceladas: 0, rejeitadas: 0, amountsCents: null, reformTaxesCents: null };

export async function listFiscalDocuments(params: FiscalListParams): Promise<FiscalDocumentsPage> {
  const data = unwrap<Partial<FiscalDocumentsPage>>(
    await api.get("/api/fiscal/v2/documents", { query: clean(params), skipGlobalErrorHandler: true }),
  );
  return {
    items: Array.isArray(data?.items) ? data.items : [],
    total: typeof data?.total === "number" ? data.total : 0,
    counters: { ...NO_COUNTERS, ...(data?.counters ?? {}) },
  };
}

/** Link curto (300 s) do ZIP com o XML e o PDF das notas escolhidas; o servidor monta o arquivo com os arquivos guardados. */
export interface FiscalSelectionLink {
  url: string;
  expiresInSeconds: number;
  documents: number;
  files: number;
  /** Notas escolhidas que ainda não têm arquivo guardado. */
  missing: string[];
}

/** Quantas notas cabem num ZIP só (o servidor recusa acima disso; o resto vai pela exportação por competência). */
export const MAX_SELECTION_DOCUMENTS = 50;

export async function requestSelectionDownload(documentIds: readonly string[]): Promise<FiscalSelectionLink> {
  return unwrap<FiscalSelectionLink>(
    await api.post("/api/fiscal/v2/documents/download-selection", { documentIds: [...documentIds] }, { skipGlobalErrorHandler: true }),
  );
}

/** `establishmentId`: as capacidades vêm do emissor que atende cada modelo naquele estabelecimento. */
export async function getFiscalModels(establishmentId?: string): Promise<FiscalModelsInfo> {
  const data = unwrap<Partial<FiscalModelsInfo>>(await api.get("/api/fiscal/v2/models", {
    ...(establishmentId ? { query: { establishmentId } } : {}),
    skipGlobalErrorHandler: true,
  }));
  return {
    branch: data?.branch ?? null,
    subtype: data?.subtype ?? null,
    primary: Array.isArray(data?.primary) ? data.primary : [],
    more: Array.isArray(data?.more) ? data.more : [],
    items: Array.isArray(data?.items) ? data.items : [],
    provider: data?.provider ?? { id: "open_notas_br", mode: "desligado", simulated: false },
    notice: data?.notice ?? null,
  };
}

export async function listEstablishments(): Promise<FiscalEstablishment[]> {
  const data = unwrap<{ items?: FiscalEstablishment[] }>(await api.get("/api/establishments", { skipGlobalErrorHandler: true }));
  return Array.isArray(data?.items) ? data.items : [];
}

export async function getCertificateStatus(establishmentId: string): Promise<FiscalCertificateStatus> {
  return unwrap<FiscalCertificateStatus>(await api.get(`/api/fiscal/v2/certificates/${enc(establishmentId)}`, { skipGlobalErrorHandler: true }));
}

/** F4-I7: só os contadores das notas recebidas (uma nota por pedido; a lista em si é da tela de recebidas). */
export async function getReceivedCounters(): Promise<ReceivedCounters> {
  const data = unwrap<{ counters?: Partial<ReceivedCounters> }>(
    await api.get("/api/fiscal/v2/received", { query: { limit: 1, offset: 0 }, skipGlobalErrorHandler: true }),
  );
  return {
    toManifest: typeof data?.counters?.toManifest === "number" ? data.counters.toManifest : 0,
    dueIn7Days: typeof data?.counters?.dueIn7Days === "number" ? data.counters.dueIn7Days : 0,
  };
}

/** Venda confirmada que ainda não tem nota fiscal viva (aviso do sino). */
export interface SaleWithoutDocument {
  saleId: string;
  number: string;
  /** AAAA-MM-DD. */
  issueDate: string;
  totalCents: number;
  /** `null` quando o cliente foi anonimizado (LGPD). */
  partyName: string | null;
  ownerId: string;
}

export interface SalesWithoutDocument {
  /** Todas as vendas sem nota, como o servidor contou. */
  count: number;
  /** As primeiras (a mais recente antes). */
  items: SaleWithoutDocument[];
}

/** Quantas vendas o sino pede junto do total (o aviso só cita a mais recente). */
export const SALES_WITHOUT_DOCUMENT_SAMPLE = 5;

/** F4-PEND-SRV: `GET /api/fiscal/v2/alerts/sales-without-document?limit=5` → `{ count, items }` (notas fiscais: ver). */
export async function getSalesWithoutDocument(): Promise<SalesWithoutDocument> {
  const data = unwrap<Partial<SalesWithoutDocument>>(
    await api.get("/api/fiscal/v2/alerts/sales-without-document", { query: { limit: SALES_WITHOUT_DOCUMENT_SAMPLE }, skipGlobalErrorHandler: true }),
  );
  return {
    count: typeof data?.count === "number" ? data.count : 0,
    items: Array.isArray(data?.items) ? data.items : [],
  };
}
/** Regime do estabelecimento: quantas versões existem (0 = ainda não informado) e por onde ele emite no dia `on` (`null` = sem perfil ou sem saber o dia dele). */
export async function getRegimeSummary(establishmentId: string, on: string | null): Promise<{ versions: number; reserve: ReserveChoice | null }> {
  const data = unwrap<{ versions?: unknown[]; profile?: ReserveChoice | null }>(await api.get(`/api/fiscal/profile/${enc(establishmentId)}/regime`, { ...(on ? { query: { on } } : {}), skipGlobalErrorHandler: true }));
  return { versions: Array.isArray(data?.versions) ? data.versions.length : 0, reserve: data?.profile ?? null };
}

export async function listDocumentFiles(documentId: string): Promise<FiscalFileMeta[]> {
  const data = unwrap<{ files?: FiscalFileMeta[] }>(await api.get(`/api/fiscal/v2/documents/${enc(documentId)}/files`, { skipGlobalErrorHandler: true }));
  return Array.isArray(data?.files) ? data.files : [];
}

export async function getFileDownloadLink(fileId: string): Promise<FiscalDownloadLink> {
  return unwrap<FiscalDownloadLink>(await api.get(`/api/fiscal/v2/files/${enc(fileId)}/download`, { skipGlobalErrorHandler: true }));
}

export interface FiscalErrorInfo {
  message: string;
  forbidden: boolean;
}

const NETWORK_DOWN = "Sem conexão com o servidor. Confira a internet e tente de novo.";

/** Texto para a pessoa: a mensagem do servidor quando existe; senão, uma frase curta e o que fazer. */
export function fiscalErrorInfo(error: unknown, fallback = "Não foi possível concluir. Tente de novo em instantes."): FiscalErrorInfo {
  if (error instanceof ApiError) {
    const status = error.httpStatus;
    const network = status === 0 || status === undefined;
    return { message: network ? NETWORK_DOWN : error.message?.trim() || fallback, forbidden: status === 403 || error.code === "forbidden" };
  }
  if (error instanceof Error && error.message) return { message: NETWORK_DOWN, forbidden: false };
  return { message: fallback, forbidden: false };
}
