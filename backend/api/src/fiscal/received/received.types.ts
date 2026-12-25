/**
 * F4-F1 (REQ-F4-012; adendo DEC-69 REQ-F4-117): notas RECEBIDAS pela distribuição DF-e, capturadas do `open_notas_br`
 * (`GET /v2/recebidos`, ONB-220 a 224) com cursor por estabelecimento. Tipos, portas, constantes e erros do módulo.
 *
 * Regras fixas:
 *  - o cursor só avança DEPOIS de gravar a página (mesma transação); replay não duplica (chave única por empresa);
 *  - intervalo mínimo entre consultas quando não há mais documento: 1 hora (NT 2015.002 v1.03 §3.5, Distribuição DF-e
 *    do Ambiente Nacional, K2 `mdfe-mdfe-notatecnica-2015-002-ws-distribuicao-dfe-v1-03`: "aguardar um tempo mínimo de
 *    uma hora para efetuar uma nova solicitação de distribuição caso receba a indicação que não existem mais
 *    documentos"; a NT 2014.002 da NF-e não está entre as fontes baixadas — PEND registrada). Nunca martela o serviço;
 *  - filial: o `open_notas_br` ainda não filtra por CNPJ do estabelecimento (ONB-220 sem esse filtro): o DZ23 filtra
 *    pelo CNPJ do DESTINATÁRIO do item; sem destinatário informado, só entra quando a empresa tem um estabelecimento;
 *  - nenhuma manifestação automática (ciência automática é decisão da dona, PEND-34: desligada). Manifestar é a F2;
 *  - XML completo (quando o emissor já entrega) vai para o arquivo fiscal da G1 (`xml_recebido`, sha256, só-inserção).
 */

import type { NoteAmountDue } from '../../../../shared/src/acquisition-reform.js';
import type { FiscalReformTaxes } from '../issuance/fiscal-document.types.js';
import type { FiscalEnvironment, FiscalProviderId, ManifestKind, ProviderContext } from '../providers/fiscal-provider.port.js';

export const RECEIVED_MODELS = ['nfe', 'cte', 'nfse_nacional'] as const;
export type ReceivedModel = (typeof RECEIVED_MODELS)[number];

export const RECEIVED_PROVIDER_STATUSES = ['autorizada', 'cancelada', 'denegada', 'desconhecida'] as const;
export type ReceivedProviderStatus = (typeof RECEIVED_PROVIDER_STATUSES)[number];

/** `resumo` = só o resumo da distribuição (NF-e antes da ciência); `completo` = o emissor já entrega o XML inteiro. */
export const RECEIVED_PAYLOAD_KINDS = ['resumo', 'completo'] as const;
export type ReceivedPayloadKind = (typeof RECEIVED_PAYLOAD_KINDS)[number];

export const RECEIVED_MANIFESTATION_STATUSES = ['sem_manifestacao', 'ciencia', 'confirmacao', 'desconhecimento', 'nao_realizada'] as const;
export type ReceivedManifestationStatus = (typeof RECEIVED_MANIFESTATION_STATUSES)[number];

/** NT 2015.002 v1.03 §3.5 (Ambiente Nacional): 1 hora de espera quando não há mais documento a pesquisar. */
export const RECEIVED_MIN_INTERVAL_MS = 60 * 60_000;
export const RECEIVED_PAGE_LIMIT = 100;
/** Páginas por rodada; se sobrar página, a próxima rodada continua sem esperar o intervalo. */
export const RECEIVED_MAX_PAGES_PER_RUN = 20;
/** XML completo pendente tentado de novo a cada rodada. */
export const RECEIVED_XML_RETRY_LIMIT = 25;
export const RECEIVED_LIST_MAX_LIMIT = 100;

/** Item da distribuição, já normalizado pelo cliente da fonte. */
export interface ReceivedDistributionItem {
  model: ReceivedModel;
  accessKey: string;
  nsu: string | null;
  issuerCnpj: string;
  issuerName: string | null;
  /** CNPJ do destinatário/tomador (filial); null quando o emissor não informou. */
  recipientCnpj: string | null;
  issuedAt: string | null;
  totalCents: number | null;
  providerStatus: ReceivedProviderStatus;
  payloadKind: ReceivedPayloadKind;
  manifestation: ManifestKind | null;
  /** AAAA-MM-DD informado pelo emissor (ONB-220); a F2 confere pela regra com fonte. */
  manifestationDeadline: string | null;
}

export interface ReceivedPage {
  items: ReceivedDistributionItem[];
  /** Cursor opaco para a próxima página; null = não há outro agora. */
  nextCursor: string | null;
  /** Fim da fila: de onde a próxima rodada recomeça. Ausente = do cursor que já estava. */
  resumeCursor?: string | null;
  /** Lacunas de NSU declaradas pelo emissor (ONB-220). */
  gaps: number;
  /** true só quando não há lacuna de NSU (ONB-220). */
  complete: boolean;
}

/** JUNCAO-R27-W1: o que aconteceu ao mandar o emissor buscar na SEFAZ. */
export interface ReceivedSyncResult {
  /** Quando a SEFAZ deixa consultar de novo (o maior entre os modelos); null = sem espera informada. */
  nextAllowedAt: string | null;
  /** Modelos cuja busca falhou: o que o emissor já tinha é lido mesmo assim, e a falha não some. */
  failures: Array<{ model: ReceivedModel; code: string }>;
}

/** Porta da fonte de distribuição (o `open_notas_br` v2 implementa em `open-notas-received.client.ts`). */
export interface ReceivedDistributionClient {
  readonly providerId: FiscalProviderId;
  /** Manda o emissor buscar os documentos novos. O `open_notas_br` só os traz quando alguém pede; ausente = a fonte busca sozinha. */
  synchronize?(ctx: ProviderContext): Promise<ReceivedSyncResult>;
  listReceivedPage(ctx: ProviderContext, req: { cursor: string | null; limit: number }): Promise<ReceivedPage>;
  /** XML completo do recebido (ONB-224), conferido pelo hash do emissor. */
  downloadReceivedXml(ctx: ProviderContext, req: { accessKey: string }): Promise<Uint8Array>;
}

export interface ResolvedReceivedSource {
  client: ReceivedDistributionClient;
  providerId: FiscalProviderId;
  environment: FiscalEnvironment;
  context: ProviderContext;
}

/** Quem é o emissor das recebidas para o estabelecimento (credencial e ambiente). Lança se não estiver ligado. */
export interface ReceivedSource {
  resolve(scope: ReceivedScope, establishment: { id: string; cnpj: string }): Promise<ResolvedReceivedSource>;
}

export interface ReceivedScope {
  tenantId: string;
  companyId: string;
}

export interface ReceivedAuditEvent {
  action: string;
  /** F4-F2: `fiscal_setup` na configuração da ciência automática. */
  resource: 'fiscal_received' | 'fiscal_setup';
  recordId: string;
  summary: string;
  after?: Record<string, unknown>;
}

export interface ReceivedActorContext extends ReceivedScope {
  actorId: string;
  actorKind: 'pessoa' | 'sistema';
  requestId?: string;
  /** Trilha na MESMA transação (`fiscal_received.*`). */
  audit(event: ReceivedAuditEvent, tx: unknown): Promise<void>;
}

export interface ReceivedEstablishment {
  id: string;
  cnpj: string;
  isHeadOffice: boolean;
  active: boolean;
  /** F4-F2: fuso do estabelecimento (data civil do prazo de manifestação e de "vence em 7 dias", ADR-0004 §2.1). */
  timeZone: string;
}

/** Linha gravada (o que a API mostra, sem o escopo). */
export interface ReceivedDocument {
  id: string;
  establishmentId: string;
  /** FIX-F6-FINAL: fuso do estabelecimento destinatário, para a tela mostrar a hora sem ler a configuração fiscal. */
  timeZone?: string;
  providerId: FiscalProviderId;
  environment: FiscalEnvironment;
  model: ReceivedModel;
  accessKey: string;
  nsu: string | null;
  issuerCnpj: string;
  issuerName: string | null;
  recipientCnpj: string | null;
  totalCents: number | null;
  issuedAt: string | null;
  providerStatus: ReceivedProviderStatus;
  payloadKind: ReceivedPayloadKind;
  manifestationStatus: ReceivedManifestationStatus;
  manifestationDeadline: string | null;
  xmlDownloaded: boolean;
  /** Conta a pagar lançada a partir desta nota (fin_documents), quando houver. */
  payableDocumentId: string | null;
  /** Importação de produtos já feita para esta chave (caminho antigo, `fiscal_received_product_imports`). */
  productImportId: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  /** F4-SRV-TELAS (F): IBS e CBS destacados, lidos do XML guardado (a view sempre traz; a linha pode não ter). */
  reformTaxes?: ReceivedReformTaxesView;
  /**
   * FIX-CUSTO-2027: o que o fornecedor cobra na nota de 2027 em diante (com CBS, IBS e Imposto Seletivo; `totalCents` é o vNF, sem eles).
   * `calculado` = a nota não traz o vNFTot. Ausente na nota de 2026 e enquanto o XML não foi lido.
   */
  amountDue?: Exclude<NoteAmountDue, { source: 'vnf' }>;
}

/**
 * F4-SRV-TELAS (F): IBS/CBS destacados da nota recebida, LIDOS do XML guardado (`reform-xml.ts`), em centavos.
 * `lido` = valores do grupo IBSCBSTot; `sem_destaque` = o XML foi lido e não destaca IBS/CBS; `nao_lido` = sem XML
 * guardado, modelo sem leitura ou XML guardado antes desta leitura existir.
 */
export interface ReceivedReformTaxesView {
  status: 'lido' | 'sem_destaque' | 'nao_lido';
  ibsCents: number | null;
  cbsCents: number | null;
}

export interface ReceivedRow extends ReceivedDocument {
  tenantId: string;
  companyId: string;
  createdBy: string;
  /** F4-SRV-TELAS (F): instante em que o XML foi lido para o IBS/CBS; ausente/null = ainda não lido. */
  reformReadAt?: string | null;
  /** Valores lidos (null = lido sem destaque, ou não lido). */
  reformRead?: FiscalReformTaxes | null;
  /** FIX-CUSTO-2027: valor devido lido do XML (`vnf` = nota de 2026); ausente/null = não lido. */
  amountDueRead?: NoteAmountDue | null;
}

/** F4-SRV-TELAS (F): soma por fornecedor (CNPJ do emitente) no período, só de recebidas autorizadas com XML guardado. */
export interface ReceivedSupplierTotalsQuery {
  establishmentId?: string;
  /** Data de emissão (AAAA-MM-DD, no fuso do estabelecimento), inclusive. */
  from?: string;
  to?: string;
  /** FIX-CODEX-O6 (D1): só este ambiente. Sem ele, o mais real com recebida nos filtros (nunca soma ambientes). */
  environment?: FiscalEnvironment;
}

export interface ReceivedSupplierTotal {
  issuerCnpj: string;
  issuerName: string | null;
  documents: number;
  totalCents: number;
  ibsCents: number;
  cbsCents: number;
  /** Notas com XML ainda não lidas para o IBS/CBS (o valor delas não está na soma). */
  unreadDocuments: number;
}

export interface ReceivedSupplierTotals {
  items: ReceivedSupplierTotal[];
  totals: Omit<ReceivedSupplierTotal, 'issuerCnpj' | 'issuerName'>;
  /** FIX-CODEX-O6 (D1): o ÚNICO ambiente somado (o pedido, ou o mais real presente); `null` = nenhuma recebida nos filtros. */
  environment: FiscalEnvironment | null;
  /** Ambientes com recebida nos filtros que ficaram FORA da soma (do mais real ao menos real). */
  otherEnvironments: FiscalEnvironment[];
  /** Sempre `true`: a soma é informativa; o crédito depende da apuração (e do contador). */
  informative: true;
}

export const RECEIVED_SUPPLIER_LIMIT = 200;

export interface ReceivedFileView {
  id: string;
  /** `xml_recebido` = a nota completa; `xml_evento` = o XML do evento de manifestação (F4-F2). */
  kind: 'xml_recebido' | 'xml_evento';
  /** Manifestação dona do `xml_evento`; null no `xml_recebido`. */
  eventId: string | null;
  sha256: string;
  sizeBytes: number;
  createdAt: string;
}

export interface ReceivedCursor {
  establishmentId: string;
  providerId: FiscalProviderId;
  cursor: string | null;
  lastCheckedAt: string | null;
  nextAllowedAt: string | null;
  complete: boolean;
  gapCount: number;
  lastErrorCode: string | null;
}

export type ReceivedUpsertResult = 'inserted' | 'updated' | 'conflict';

export interface ReceivedListQuery {
  establishmentId?: string;
  model?: ReceivedModel;
  providerStatus?: ReceivedProviderStatus;
  /** `a_manifestar` = NF-e autorizada sem manifestação conclusiva; `vence_7_dias` = a manifestar com prazo em até 7 dias. */
  manifestation?: 'a_manifestar' | 'vence_7_dias' | ReceivedManifestationStatus;
  /** Data de emissão (AAAA-MM-DD), inclusive. */
  from?: string;
  to?: string;
  /** Chave, CNPJ ou nome do emitente. */
  search?: string;
  /** F4-SRV-TELAS (F): só com XML completo guardado (`true`) ou só sem (`false`). */
  hasXml?: boolean;
  /** F4-F3: só as que já viraram conta a pagar (com) ou só as que ainda não (sem). */
  payable?: 'com' | 'sem';
  /**
   * FIX-O7 (G-05): só as que já tiveram entrada de estoque (`sim`) ou só as que ainda não (`nao`). Entrada = a chave tem linha em
   * `purchase_xml_entries` da empresa (entrada pelo XML, importação de produtos ou vínculo a recebimento da F5-C3) ou importação
   * de produtos do caminho antigo (`fiscal_received_product_imports`). Ausente = todas (a tela da F4 não muda).
   */
  entered?: 'sim' | 'nao';
  limit?: number;
  offset?: number;
}

export interface ReceivedListResult {
  items: ReceivedDocument[];
  total: number;
  counters: { toManifest: number; dueIn7Days: number };
}

export interface ReceivedCaptureReport {
  establishmentId: string;
  providerId: FiscalProviderId;
  pages: number;
  received: number;
  inserted: number;
  updated: number;
  ignoredOtherEstablishment: number;
  ignoredWithoutRecipient: number;
  xmlStored: number;
  xmlFailed: number;
  gaps: number;
  complete: boolean;
  nextAllowedAt: string;
}

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem com a próxima ação)
 * ---------------------------------------------------------------------------------------------- */

const ERRORS = {
  FISCAL_RECEIVED_NOT_FOUND: { status: 404, message: 'Nota recebida não encontrada nesta empresa. Confira a lista de notas recebidas.' },
  FISCAL_RECEIVED_ESTABLISHMENT_NOT_FOUND: { status: 404, message: 'Estabelecimento não encontrado (ou inativo) nesta empresa. Confira o cadastro de estabelecimentos.' },
  FISCAL_RECEIVED_TOO_SOON: {
    status: 429,
    message: 'A última consulta não trouxe documento novo; pela regra do Ambiente Nacional, a próxima consulta só depois do intervalo mínimo. Tente de novo mais tarde.',
  },
  FISCAL_RECEIVED_SOURCE_UNAVAILABLE: {
    status: 503,
    message: 'O emissor fiscal (open_notas_br) não está ligado ou não respondeu para buscar as notas recebidas. Nada foi alterado; confira a conexão em Configurações fiscais.',
  },
  FISCAL_RECEIVED_FILE_NOT_FOUND: { status: 404, message: 'Arquivo não encontrado nesta nota recebida. Abra a nota e confira os arquivos guardados.' },
  FISCAL_RECEIVED_DOWNLOAD_TTL_INVALID: { status: 400, message: 'O prazo do link de download vai de 1 a 900 segundos.' },
  FISCAL_RECEIVED_STORAGE_UNAVAILABLE: { status: 503, message: 'O armazenamento de arquivos não respondeu. Nenhum link foi gerado; tente de novo.' },
} as const;

export type FiscalReceivedErrorCode = keyof typeof ERRORS;
export const FISCAL_RECEIVED_ERROR_CODES = Object.keys(ERRORS) as FiscalReceivedErrorCode[];

export function fiscalReceivedErrorStatus(code: FiscalReceivedErrorCode): number {
  return ERRORS[code].status;
}

export class FiscalReceivedError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: FiscalReceivedErrorCode, readonly details?: Record<string, unknown>, message?: string) {
    super(message ?? ERRORS[code].message);
    this.name = 'FiscalReceivedError';
    this.statusCode = ERRORS[code].status;
  }
}
