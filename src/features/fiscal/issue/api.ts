/**
 * F4-I3 — cliente das rotas de "emitir nota" a partir da venda, do ciclo do contrato e da venda do PDV (F4-H1), mais a
 * consulta da nota emitida (D4). Ambiente, emissor, estabelecimento e descrição dos itens vêm na própria prévia.
 *
 * O navegador NUNCA calcula imposto: tudo que aparece na prévia vem do servidor, em centavos inteiros e em partes por
 * milhão (ppm); aqui só se formata. A chave de idempotência e o `previewHash` vão no corpo e a chave também no cabeçalho.
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

export type IssueDocumentType = "nfe" | "nfce" | "nfse" | "nfse_nacional";

export type IssueOrigin =
  | { kind: "venda"; saleId: string }
  | { kind: "contrato_ciclo"; contractId: string; cycleId: string }
  | { kind: "pdv"; posSaleId: string };

export type FiscalEnvironment = "simulacao" | "homologacao" | "producao";
export type FiscalProviderId = "focus_nfe" | "open_notas_br";

export type IssueStatus =
  | "rascunho" | "enviando" | "processando" | "autorizada" | "rejeitada" | "denegada" | "cancelamento_pendente"
  | "cancelada" | "erro_envio" | "situacao_incerta" | "em_contingencia";

/** O que falta para emitir, com a próxima ação e o link do cadastro (quando o servidor sabe qual é). */
export interface IssueGap {
  code: string;
  itemId: string | null;
  message: string;
  link: string | null;
}

export interface TaxSourceView {
  kind: string;
  status: string;
  act: string;
  article: string | null;
  url: string | null;
  validatedBy: string | null;
  label: string;
}

export interface PreviewTaxLine {
  taxKind: string;
  cst: string | null;
  baseCents: number;
  ratePpm: number;
  amountCents: number;
  rule: string;
  informative: boolean;
  withheld: boolean;
  source: TaxSourceView;
}

export interface PreviewItem {
  itemId: string;
  /** Descrição da linha da operação (do servidor). */
  description?: string | null;
  cfop: string | null;
  taxes: PreviewTaxLine[];
  warnings: string[];
}

export interface PreviewTotals {
  productsCents: number;
  documentCents: number;
  withheldCents: number;
  expectedNetCents: number;
  /** R27: o que o cliente paga quando CBS e IBS são cobrados por fora de `documentCents`. Ausente = `documentCents`. */
  payableCents?: number;
  taxesOnTopCents?: number;
  /** Por imposto (`icms`, `pis`, `ibs_uf`…): base e valor. */
  [taxKind: string]: number | undefined | { baseCents: number; amountCents: number };
}

/** Emissor que vai atender a nota (escolha do servidor por estabelecimento e por modelo) e o ambiente. */
export interface IssueIssuer {
  id: FiscalProviderId;
  label: string;
  environment: FiscalEnvironment;
  simulated: boolean;
  /** Ligado e com o modelo; a conexão da empresa é conferida ao emitir. */
  available: boolean;
  message: string | null;
}

export interface OriginPreview {
  origin: { kind: string; id: string; label: string };
  type: IssueDocumentType;
  establishmentId: string;
  /** O estabelecimento que emite (nome e CNPJ); `null` = o servidor não informou. */
  establishment?: { id: string; name: string; cnpj: string } | null;
  /** Ambiente em que a nota vai sair; `null` = o servidor não sabe dizer agora. */
  environment?: FiscalEnvironment | null;
  issuer?: IssueIssuer | null;
  factDate: string;
  previewHash: string;
  /** A trava da Reforma vai recusar esta nota (o motivo está nos avisos): a tela não oferece a confirmação. Ausente = não trava. */
  blocked?: true;
  recipient: { partyId: string | null; name: string | null; identified: boolean };
  installments: Array<{ number: number; dueDate: string; amountCents: number }>;
  serviceCompetenceDate: string | null;
  preview: {
    model: string;
    purpose: string;
    items: PreviewItem[];
    rules: Array<{ id: string; version: number }>;
    warnings: string[];
    totals: PreviewTotals;
  };
}

/** A nota como o servidor devolve (só o que as telas de emissão usam). */
export interface IssuedDocument {
  id: string;
  type: IssueDocumentType;
  status: IssueStatus;
  environment: FiscalEnvironment;
  providerId: FiscalProviderId;
  attempt: number;
  number: string | null;
  series: string | null;
  accessKey: string | null;
  protocol: string | null;
  authorizedAt: string | null;
  factDate: string;
  legallyValid: boolean;
  rejection: { code: string; message: string } | null;
  totals: { documentCents: number; withheldCents: number; expectedNetCents: number };
  origin: { kind: string; id: string };
  createdAt: string;
}

/** Grupo de itens da operação (produto → NF-e/NFC-e; serviço → NFS-e) e a nota viva dele (no máximo uma). */
export interface OriginGroup {
  group: "produto" | "servico";
  types: IssueDocumentType[];
  itemCount: number;
  items: Array<{ itemId: string; description: string }>;
  live: IssuedDocument | null;
}

export interface OriginDocuments {
  documents: IssuedDocument[];
  live: IssuedDocument[];
  /** Vazio = o servidor não sabe dizer agora (ex.: venda ainda não confirmada). */
  groups: OriginGroup[];
}
function unwrap<T>(value: unknown): T {
  if (value && typeof value === "object" && "data" in value) return (value as { data: T }).data;
  return value as T;
}

export const ORIGIN_DOCUMENT_TYPES: Record<IssueOrigin["kind"], IssueDocumentType[]> = {
  // NFC-e só na venda nascida de um orçamento do caixa: quem decide é o servidor.
  venda: ["nfe", "nfce", "nfse", "nfse_nacional"],
  contrato_ciclo: ["nfse", "nfse_nacional", "nfe"],
  pdv: ["nfce", "nfe"],
};

export function originBasePath(origin: IssueOrigin): string {
  const enc = encodeURIComponent;
  switch (origin.kind) {
    case "venda":
      return `/api/sales/${enc(origin.saleId)}/fiscal-documents`;
    case "contrato_ciclo":
      return `/api/recurring-contracts/${enc(origin.contractId)}/cycles/${enc(origin.cycleId)}/fiscal-documents`;
    case "pdv":
      return `/api/pos/sales/${enc(origin.posSaleId)}/fiscal-documents`;
  }
}

export function originKey(origin: IssueOrigin): string {
  switch (origin.kind) {
    case "venda":
      return `venda:${origin.saleId}`;
    case "contrato_ciclo":
      return `contrato_ciclo:${origin.contractId}:${origin.cycleId}`;
    case "pdv":
      return `pdv:${origin.posSaleId}`;
  }
}

export async function previewIssue(origin: IssueOrigin, input: { type: IssueDocumentType; establishmentId?: string }): Promise<OriginPreview> {
  const body = { type: input.type, ...(input.establishmentId ? { establishmentId: input.establishmentId } : {}) };
  return unwrap<{ preview: OriginPreview }>(await api.post(`${originBasePath(origin)}/preview`, body)).preview;
}

export interface IssueInput {
  type: IssueDocumentType;
  previewHash: string;
  idempotencyKey: string;
  establishmentId?: string;
}

export async function issueFromOrigin(origin: IssueOrigin, input: IssueInput): Promise<IssuedDocument> {
  const body = {
    type: input.type,
    previewHash: input.previewHash,
    idempotencyKey: input.idempotencyKey,
    ...(input.establishmentId ? { establishmentId: input.establishmentId } : {}),
  };
  return unwrap<{ document: IssuedDocument }>(await api.post(originBasePath(origin), body, { idempotencyKey: input.idempotencyKey })).document;
}

export async function listOriginDocuments(origin: IssueOrigin): Promise<OriginDocuments> {
  const data = unwrap<Partial<OriginDocuments> | null>(await api.get(originBasePath(origin)));
  return { documents: data?.documents ?? [], live: data?.live ?? [], groups: Array.isArray(data?.groups) ? data.groups : [] };
}

export async function getIssuedDocument(id: string): Promise<IssuedDocument> {
  return unwrap<{ document: IssuedDocument }>(await api.get(`/api/fiscal/v2/documents/${encodeURIComponent(id)}`)).document;
}

/* ------------------------------------------------------------------------------------------------
 * Erros
 * ---------------------------------------------------------------------------------------------- */

/** Código do emissor quando a remoção do certificado A1 foi pedida e ainda não terminou: a emissão do estabelecimento fica bloqueada. */
export const CERTIFICATE_REMOVAL_PENDING_CODE = "CERTIFICADO_REMOCAO_PENDENTE";

export interface IssueErrorInfo {
  message: string;
  serverCode: string | null;
  httpStatus: number | null;
  gaps: IssueGap[];
  /** A operação mudou depois da prévia: abrir a prévia de novo (chave nova). */
  stale: boolean;
  /** Já existe nota viva para esta operação e modelo: mostrar a nota. */
  alreadyIssued: boolean;
  /** O emissor recusou porque a remoção do certificado A1 foi pedida e não terminou (`providerCode` CERTIFICADO_REMOCAO_PENDENTE): mostrar como concluir. */
  certificateRemovalPending: boolean;
  /** O pedido pode ter chegado ao servidor (rede ou 5xx): repetir com a MESMA chave é seguro. */
  uncertain: boolean;
}

/** Cadastros que o servidor ainda não sabe apontar: configurações da empresa (as regras fiscais moram lá hoje). */
const SETTINGS_LINK = "/dashboard/configuracoes?section=empresa";
const SETTINGS_CODES = new Set(["TAX_SETUP_MISSING", "TAX_RULE_NOT_FOUND", "TAX_RULE_NOT_APPLICABLE", "TAX_RULE_AMBIGUOUS", "OPERATION_RULE_MISSING"]);

/** Só caminhos da própria aplicação viram link (nunca endereço de fora). */
export function safeInternalLink(link: unknown): string | null {
  return typeof link === "string" && link.startsWith("/") && !link.startsWith("//") ? link : null;
}

function parseGaps(value: unknown): IssueGap[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object")
    .map((entry) => {
      const code = typeof entry.code === "string" ? entry.code : "FISCAL_GAP";
      return {
        code,
        itemId: typeof entry.itemId === "string" ? entry.itemId : null,
        message: typeof entry.message === "string" ? entry.message : "Falta um dado para emitir.",
        link: safeInternalLink(entry.link) ?? (SETTINGS_CODES.has(code) ? SETTINGS_LINK : null),
      };
    });
}

export function issueErrorInfo(error: unknown): IssueErrorInfo {
  const failure = ApiError.from(error);
  const serverCode = typeof failure.details?.serverCode === "string" ? failure.details.serverCode : null;
  const status = failure.httpStatus ?? null;
  const gaps = parseGaps(failure.details?.gaps);
  let message = failure.message;
  if (failure.code === "forbidden") message = "Seu perfil não permite emitir notas fiscais. Peça a quem administra a empresa.";
  if (failure.code === "network" || failure.code === "timeout") {
    message = "Não deu para confirmar se a nota foi enviada. Confira a situação antes de emitir outra; tentar de novo é seguro, a chave é a mesma.";
  }
  return {
    message,
    serverCode,
    httpStatus: status,
    gaps,
    stale: serverCode === "FISCAL_PREVIEW_STALE",
    alreadyIssued: serverCode === "FISCAL_DOCUMENT_ALREADY_ISSUED",
    certificateRemovalPending: failure.details?.providerCode === CERTIFICATE_REMOVAL_PENDING_CODE,
    uncertain: failure.code === "network" || failure.code === "timeout" || (status !== null && status >= 500),
  };
}
