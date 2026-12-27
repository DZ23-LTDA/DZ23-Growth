/**
 * F4-I4 — cliente das notas fiscais RECEBIDAS (`/api/fiscal/v2/received*`): lista com contadores, busca agora, prévia e envio
 * da manifestação do destinatário, XML guardado, conta a pagar sugerida e lançada, e os alertas de prazo.
 *
 * Só HTTP: quem decide o estado, o prazo, a prévia e o que a nota aceita é o servidor. Dinheiro em centavos inteiros
 * (`*Cents`); datas `AAAA-MM-DD`. O navegador nunca calcula imposto nem total fiscal: devolve o `previewHash` e as parcelas que
 * a pessoa escreveu, e o servidor confere.
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

import { unwrap, type FiscalEnvironment, type FiscalEventSending } from "../api";
import { detailErrorInfo, type DetailErrorInfo } from "../detail/api";

export type ReceivedModel = "nfe" | "cte" | "nfse_nacional";
export type ReceivedProviderStatus = "autorizada" | "cancelada" | "denegada" | "desconhecida";
export type ReceivedManifestationStatus = "sem_manifestacao" | "ciencia" | "confirmacao" | "desconhecimento" | "nao_realizada";

/** Os quatro tipos de manifestação do destinatário (eventos 210210, 210200, 210220 e 210240). */
export const MANIFEST_KINDS = ["ciencia", "confirmacao", "desconhecimento", "nao_realizada"] as const;
export type ManifestKind = (typeof MANIFEST_KINDS)[number];

/** Nota recebida como o servidor devolve na lista. */
export interface ReceivedNote {
  id: string;
  establishmentId: string;
  /** Fuso do estabelecimento da nota (FIX-F6-FINAL): a hora dela é a de lá. */
  timeZone?: string | null;
  providerId: string;
  environment: FiscalEnvironment;
  model: ReceivedModel;
  accessKey: string;
  nsu: string | null;
  issuerCnpj: string;
  issuerName: string | null;
  recipientCnpj: string | null;
  /** `null` = o emissor não informou o valor (a nota não vira conta a pagar). */
  totalCents: number | null;
  /** FIX-CUSTO-2027: o que o fornecedor cobra na nota de 2027 em diante (com CBS e IBS); ausente = vale o `totalCents`. */
  amountDue?: { source: "vnftot" | "calculado"; cents: number };
  issuedAt: string | null;
  providerStatus: ReceivedProviderStatus;
  payloadKind: "resumo" | "completo";
  manifestationStatus: ReceivedManifestationStatus;
  /** Último dia (AAAA-MM-DD) para a manifestação conclusiva, com fonte no servidor; `null` = sem prazo conferido. */
  manifestationDeadline: string | null;
  /** O XML completo já está guardado (dá para baixar). */
  xmlDownloaded: boolean;
  /** Título a pagar lançado a partir da nota; `null` = ainda não lançada. */
  payableDocumentId: string | null;
  productImportId: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  /** O último pedido de manifestação; `null` = nunca houve. */
  sending?: FiscalEventSending | null;
}

export interface ReceivedCountersView {
  toManifest: number;
  dueIn7Days: number;
}

export interface ReceivedPage {
  items: ReceivedNote[];
  total: number;
  counters: ReceivedCountersView;
}

/** Os filtros que o servidor aceita: manifestação (um por vez) e "sem conta a pagar". */
export interface ReceivedListParams {
  manifestation?: "a_manifestar" | "vence_7_dias";
  payable?: "sem";
  limit: number;
  offset: number;
}

export interface ReceivedFile {
  id: string;
  kind: "xml_recebido" | "xml_evento";
  eventId: string | null;
  sha256: string;
  sizeBytes: number;
  createdAt: string;
}

export interface ReceivedAlert {
  id: string;
  receivedId: string;
  /** 7, 3 ou 1 dia antes do prazo (uma vez cada, gravado pela rotina do servidor). */
  thresholdDays: 7 | 3 | 1;
  dueDate: string;
  createdAt: string;
  title: string;
  accessKey: string;
  issuerName: string | null;
}

/** Alertas de prazo ativos: `count` é o total do servidor (pode passar de `alerts.length`, que respeita o `limit` pedido). */
export interface ReceivedAlertsPage {
  count: number;
  alerts: ReceivedAlert[];
}

/** O máximo que a rota entrega de uma vez (1 a 200): a lista cobre o destaque de cada nota; o total vem em `count`. */
export const RECEIVED_ALERTS_LIMIT = 200;

export interface CaptureReport {
  establishmentId: string;
  received: number;
  inserted: number;
  updated: number;
  complete: boolean;
}

/** Prévia da manifestação (`GET …/manifestation/preview?kind=`). */
export interface ManifestPreview {
  allowed: boolean;
  code?: string;
  reason?: string;
  kind: ManifestKind;
  eventType: string;
  sequence: number;
  /** Último dia da manifestação; `null` = sem regra com fonte (não bloqueia). */
  dueDate: string | null;
  deadlineSource: string;
  requiresJustification: boolean;
  justification: { min: number; max: number } | null;
  consequences: string[];
  previewHash: string;
}

export interface ManifestInput {
  kind: ManifestKind;
  justification?: string;
  previewHash: string;
  idempotencyKey: string;
}

export interface ManifestationView {
  id: string;
  receivedId: string;
  kind: ManifestKind;
  result: "registrado" | "rejeitado" | "situacao_incerta" | "nao_enviado";
  protocol: string | null;
  registeredAt: string | null;
  justification: string | null;
  rejection: { code: string; message: string | null } | null;
}

export interface ManifestOutcome {
  received: ReceivedNote;
  manifestation: ManifestationView;
  replay: boolean;
}

export interface PayableInstallment {
  number: string;
  dueDate: string;
  amountCents: number;
}

export interface DdaMatch {
  id: string;
  amountCents: number;
  dueDate: string;
  beneficiaryName: string;
  matches: "parcela" | "total";
  installmentNumber: string | null;
}

/** Conta a pagar sugerida pelo servidor a partir do XML da nota. */
export interface PayableSuggestion {
  receivedId: string;
  /** Preenchido = já lançada (a tela esconde o botão e mostra o link do título). */
  payableDocumentId: string | null;
  totalCents: number;
  competenceDate: string;
  documentNumber: string | null;
  /** `xml` = parcelas das duplicatas do XML; `total` = uma parcela pelo valor da nota. */
  source: "xml" | "total";
  installments: PayableInstallment[];
  supplier: { document: string; name: string; partyId: string | null; willCreate: boolean };
  ddaMatches: DdaMatch[];
  warnings: string[];
}

export interface CreatePayableInput {
  categoryId: string;
  costCenterId?: string;
  /** Só quando a pessoa ajustou as parcelas; sem ela, o servidor usa a sugestão. */
  installments?: Array<{ dueDate: string; amountCents: number }>;
  /** A pessoa confirmou lançar pela soma das duplicatas mesmo diferente do total da nota (só depois do 422 `PAYABLE_TOTAL_MISMATCH`). */
  acceptTotalMismatch?: true;
  idempotencyKey: string;
}

export interface CreatedPayable {
  replayed: boolean;
  payable: {
    documentId: string;
    totalCents: number;
    competenceDate: string;
    installments: Array<{ id: string; number: number; dueDate: string; amountCents: number }>;
  };
  supplier: { partyId: string; created: boolean };
}

const enc = encodeURIComponent;
const base = (id: string) => `/api/fiscal/v2/received/${enc(id)}`;
const NO_COUNTERS: ReceivedCountersView = { toManifest: 0, dueIn7Days: 0 };

export async function listReceived(params: ReceivedListParams): Promise<ReceivedPage> {
  const query: Record<string, string | number> = { limit: params.limit, offset: params.offset };
  if (params.manifestation) query.manifestation = params.manifestation;
  if (params.payable) query.payable = params.payable;
  const data = unwrap<Partial<ReceivedPage>>(await api.get("/api/fiscal/v2/received", { query, skipGlobalErrorHandler: true }));
  return {
    items: Array.isArray(data?.items) ? data.items : [],
    total: typeof data?.total === "number" ? data.total : 0,
    counters: { ...NO_COUNTERS, ...(data?.counters ?? {}) },
  };
}

/** `GET /api/fiscal/v2/received/alerts?limit=` → `{ count, alerts }`: só os acionáveis, do mais urgente ao mais recente. */
export async function listReceivedAlerts(limit: number = RECEIVED_ALERTS_LIMIT): Promise<ReceivedAlertsPage> {
  const data = unwrap<Partial<ReceivedAlertsPage>>(await api.get("/api/fiscal/v2/received/alerts", { query: { limit }, skipGlobalErrorHandler: true }));
  const alerts = Array.isArray(data?.alerts) ? data.alerts : [];
  return { count: typeof data?.count === "number" ? data.count : alerts.length, alerts };
}

/** FIX-O13 (item 4): estabelecimento que "Buscar agora" consulta (id, CNPJ e se é a matriz; nada de configuração). */
export interface CaptureTarget {
  id: string;
  cnpj: string;
  isHeadOffice: boolean;
}

/** `GET /api/fiscal/v2/received/capture-targets` (notas recebidas: editar) — para quem manifesta sem ver as configurações fiscais. */
export async function listCaptureTargets(): Promise<CaptureTarget[]> {
  const data = unwrap<{ establishments?: CaptureTarget[] }>(await api.get("/api/fiscal/v2/received/capture-targets", { skipGlobalErrorHandler: true }));
  return Array.isArray(data?.establishments) ? data.establishments : [];
}

export async function captureReceived(establishmentId: string): Promise<CaptureReport> {
  return unwrap<{ report: CaptureReport }>(await api.post("/api/fiscal/v2/received/capture", { establishmentId }, { skipGlobalErrorHandler: true })).report;
}

/** Arquivos guardados da nota (o XML completo e os XML dos eventos de manifestação). */
export async function listReceivedFiles(id: string): Promise<ReceivedFile[]> {
  const data = unwrap<{ received?: { files?: ReceivedFile[] } }>(await api.get(base(id), { skipGlobalErrorHandler: true }));
  return Array.isArray(data?.received?.files) ? data.received.files : [];
}

export async function getReceivedDownloadLink(id: string, fileId: string): Promise<{ url: string; expiresInSeconds: number }> {
  return unwrap<{ url: string; expiresInSeconds: number }>(await api.get(`${base(id)}/downloads/${enc(fileId)}`, { skipGlobalErrorHandler: true }));
}

export async function getManifestPreview(id: string, kind: ManifestKind): Promise<ManifestPreview> {
  return unwrap<{ preview: ManifestPreview }>(await api.get(`${base(id)}/manifestation/preview`, { query: { kind }, skipGlobalErrorHandler: true })).preview;
}

export async function manifestReceived(id: string, input: ManifestInput): Promise<ManifestOutcome> {
  const body = {
    kind: input.kind,
    previewHash: input.previewHash,
    idempotencyKey: input.idempotencyKey,
    ...(input.justification ? { justification: input.justification } : {}),
  };
  return unwrap<ManifestOutcome>(await api.post(`${base(id)}/manifestation`, body, { idempotencyKey: input.idempotencyKey, skipGlobalErrorHandler: true }));
}

export async function getPayableSuggestion(id: string): Promise<PayableSuggestion> {
  return unwrap<{ suggestion: PayableSuggestion }>(await api.get(`${base(id)}/payable-suggestion`, { skipGlobalErrorHandler: true })).suggestion;
}

export async function createReceivedPayable(id: string, input: CreatePayableInput): Promise<CreatedPayable> {
  const body = {
    categoryId: input.categoryId,
    idempotencyKey: input.idempotencyKey,
    ...(input.costCenterId ? { costCenterId: input.costCenterId } : {}),
    ...(input.installments ? { installments: input.installments } : {}),
    ...(input.acceptTotalMismatch ? { acceptTotalMismatch: true } : {}),
  };
  return unwrap<CreatedPayable>(await api.post(`${base(id)}/payable`, body, { idempotencyKey: input.idempotencyKey, skipGlobalErrorHandler: true }));
}

/** Onde a pessoa vê o título a pagar lançado (o financeiro abre o detalhe do título achado). */
export const payableLink = (documentId: string): string => `/dashboard/financeiro?aba=pagar&registro=${enc(documentId)}`;

export interface ReceivedErrorInfo extends DetailErrorInfo {
  /** A nota mudou depois da prévia (ou outra manifestação entrou ao mesmo tempo; ou o catálogo, na importação): pedir a prévia de novo. */
  previewStale: boolean;
  /** `PAYABLE_ALREADY_CREATED`: o título que já existe. */
  payableDocumentId: string | null;
  /** `PAYABLE_TOTAL_MISMATCH` (422): as duplicatas do XML somam diferente do total da nota; valores em centavos, como o servidor devolveu. */
  totalMismatch: { noteTotalCents: number; payableTotalCents: number } | null;
  /** `FISCAL_RECEIVED_PAYABLE_HOMOLOGATION` (409): nota de homologação não vira conta a pagar; repetir não adianta. */
  homologation: boolean;
  /** FIX-O10B (M-03) `FISCAL_RECEIVED_PAYABLE_OPEN_MANUAL_RECEIPT` (409): o recebimento feito à mão, sem nota, já tem conta; o caminho é ligar a nota em Compras. */
  openManualReceipt: boolean;
}

/** FIX-O10B: onde a nota se liga ao recebimento feito à mão (Compras → Notas para dar entrada). */
export const PURCHASE_NOTES_LINK = "/dashboard/compras?aba=notas";

/** A manifestação mudou depois da prévia, ou o XML/catálogo mudou depois da prévia dos produtos: pedir a prévia de novo. */
const STALE_PREVIEW_CODES = new Set(["FISCAL_MANIFEST_PREVIEW_STALE", "FISCAL_MANIFEST_CONCURRENT", "FISCAL_PREVIEW_STALE"]);

const isCents = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);

/** Texto para a pessoa: a mensagem do servidor quando existe; senão, uma frase curta com o que fazer. */
export function receivedErrorInfo(error: unknown, fallback?: string): ReceivedErrorInfo {
  const info = detailErrorInfo(error, fallback);
  const details = ApiError.from(error).details;
  return {
    ...info,
    previewStale: info.serverCode !== null && STALE_PREVIEW_CODES.has(info.serverCode),
    payableDocumentId: typeof details?.payableDocumentId === "string" ? details.payableDocumentId : null,
    totalMismatch: info.serverCode === "PAYABLE_TOTAL_MISMATCH" && isCents(details?.noteTotalCents) && isCents(details?.payableTotalCents)
      ? { noteTotalCents: details.noteTotalCents, payableTotalCents: details.payableTotalCents }
      : null,
    homologation: info.serverCode === "FISCAL_RECEIVED_PAYABLE_HOMOLOGATION",
    openManualReceipt: info.serverCode === "FISCAL_RECEIVED_PAYABLE_OPEN_MANUAL_RECEIPT",
  };
}
