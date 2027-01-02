/**
 * F4-D4 (+ adendo DEC-69): documento fiscal v2 ligado à operação de origem. Tipos, portas e erros do módulo de emissão.
 *
 * - Um documento por TENTATIVA: a nota "viva" (que conta para "uma nota por origem") é a de estado vivo
 *   (`LIVE_FISCAL_STATUSES`); rejeitada, denegada, erro de envio e cancelada deixam a origem livre para uma tentativa
 *   nova, que nasce com `attempt + 1`, referência nova e `replacesReference` = referência da tentativa anterior
 *   (ONB-021, REQ-F4-103, PEND-51).
 * - "Autorizada" só com a prova do modelo (catálogo `backend/shared/src/fiscal-document-models.ts`, D1b): o serviço
 *   confere de novo o que o adaptador mapeou e o gatilho do banco confere uma terceira vez.
 * - Dinheiro em centavos inteiros (`*Cents`); nada de float.
 * - "Só os seus" (R-F4-01 do LEDGER, ajustado aqui): o vendedor vê as notas cujo DONO DA OPERAÇÃO DE ORIGEM é ele
 *   (`originOwnerId`, lido pela porta `FiscalOriginReader`); na emissão manual, o dono é quem emitiu.
 */

import type { PartyReach } from '../../parties/party-reach.js';
import type { FiscalDocumentModel } from '../../../../shared/src/fiscal-document-models.js';
import type { CollectedTaxes, PriceTaxMode } from '../../../../shared/src/price-tax.js';
import type { EmitterDeclaration, EmitterUnavailable } from '../providers/capability-error-code.js';
import type {
  CanonicalFiscalStatus,
  DocumentKind,
  FiscalAuthority,
  FiscalEnvironment,
  FiscalProviderClientV2,
  FiscalProviderId,
  ProviderContext,
  ProviderDocument,
} from '../providers/fiscal-provider.port.js';
import type { TaxCalculationSnapshotInput } from '../tax-engine/calculation.repository.js';

export type { CanonicalFiscalStatus, DocumentKind, FiscalAuthority, FiscalEnvironment, FiscalProviderId };

/** Operações que originam documento fiscal (adendo DEC-69: transporte, manifesto e declaração de conteúdo). */
export const FISCAL_ORIGIN_KINDS = [
  'venda', 'contrato_ciclo', 'pdv', 'manual', 'devolucao', 'complementar', 'prestacao_transporte', 'manifesto', 'declaracao_conteudo',
] as const;
export type FiscalOriginKind = (typeof FISCAL_ORIGIN_KINDS)[number];

export const FISCAL_PURPOSES = ['normal', 'devolucao', 'complementar', 'ajuste'] as const;
export type FiscalPurpose = (typeof FISCAL_PURPOSES)[number];

/** Os 11 modelos com motor (DEC-69). NF3e, NFAg, BP-e e GTV-e ficam fora (M7, `FISCAL_DOCUMENT_MODEL_WITHOUT_ENGINE`). */
export type FiscalDocumentType = DocumentKind;

/** Tipos de evento do documento (`public.fiscal_document_events.kind`), incluindo os da DEC-69. */
export const FISCAL_DOCUMENT_EVENT_KINDS = [
  'emissao', 'consulta', 'cancelamento', 'cce', 'devolucao', 'contingencia', 'manifestacao', 'reenvio',
  'encerramento', 'inclusao_condutor', 'inclusao_dfe', 'pagamento_operacao', 'epec', 'comprovante_entrega',
  'cancelamento_comprovante_entrega', 'informacoes_gtv', 'desacordo', 'cancelamento_desacordo', 'rtc',
] as const;
export type FiscalDocumentEventKind = (typeof FISCAL_DOCUMENT_EVENT_KINDS)[number];

export const FISCAL_DOCUMENT_EVENT_RESULTS = ['registrado', 'rejeitado', 'processando', 'situacao_incerta', 'sucesso', 'falha', 'alerta'] as const;
export type FiscalDocumentEventResult = (typeof FISCAL_DOCUMENT_EVENT_RESULTS)[number];

export interface FiscalDocumentTotals {
  documentCents: number;
  withheldCents: number;
  expectedNetCents: number;
  /** R27: o que o cliente paga, com CBS e IBS por fora (`payable_cents`). Ausente = igual a `documentCents`. */
  payableCents?: number;
}

export interface FiscalRejection {
  code: string;
  message: string;
}

/** Orientação do cupom recusado por chegar atrasado (`late-receipt.ts`). `canReissue`: emitir de novo por aqui resolve. */
export interface FiscalLateReceipt {
  canReissue: boolean;
  title: string;
  steps: string[];
  sources: Array<{ label: string; url: string }>;
}

export interface FiscalDocumentV2 {
  id: string;
  establishmentId: string;
  /** FIX-F6-FINAL: fuso do estabelecimento emitente, para a tela mostrar a hora da nota sem ler a configuração fiscal. Ausente em memória. */
  timeZone?: string | null;
  providerId: FiscalProviderId;
  environment: FiscalEnvironment;
  authority: FiscalAuthority;
  type: FiscalDocumentType;
  purpose: FiscalPurpose;
  origin: { kind: FiscalOriginKind; id: string };
  /** Dono da operação de origem ("só os seus"). */
  originOwnerId: string;
  attempt: number;
  reference: string;
  /** Referência da tentativa anterior (`substitui_referencia`); null na 1ª tentativa. */
  replacesReference: string | null;
  replacesDocumentId: string | null;
  status: CanonicalFiscalStatus;
  /** Status cru do provedor (guardado como texto, inclusive o não documentado). */
  providerStatus: string;
  accessKey: string | null;
  number: string | null;
  series: string | null;
  verificationCode: string | null;
  protocol: string | null;
  authorizedAt: string | null;
  /** `dhProc` da NFS-e Nacional. */
  processedAt: string | null;
  /** cStat da autoridade. */
  authorityStatusCode: string | null;
  /** tpAmb da autoridade (1 produção, 2 homologação). */
  authorityEnvironment: '1' | '2' | null;
  factDate: string;
  calculationId: string;
  previewHash: string;
  totals: FiscalDocumentTotals;
  recipientPartyId: string | null;
  referencedDocumentId: string | null;
  standingApprovalId: string | null;
  rejection: FiscalRejection | null;
  /** Reconsulta (worker `reconsulta-fiscal`). */
  recheck: { pendingSince: string | null; nextCheckAt: string | null; checkCount: number; alertAt: string | null; lastCheckedAt: string | null };
  /** Só simulação e homologação: nunca vale como nota fiscal (selo na tela). */
  legallyValid: boolean;
  /**
   * F4-E1: instante do registro do evento de cancelamento (dhRegEvento/dhProc do emissor; sem ele, o instante em que o
   * DZ23 recebeu a prova). Só existe com a nota `cancelada` — nunca na resposta 2xx sem protocolo do evento.
   */
  cancelledAt?: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  /**
   * F4-SRV-TELAS: IBS e CBS destacados na nota, lidos do snapshot do cálculo (`result.totals`). Só a lista traz; `null` = o
   * cálculo não tem linha de IBS nem de CBS (nada destacado). Centavos inteiros.
   */
  reformTaxes?: FiscalReformTaxes | null;
  /**
   * F4-E5: nota em `erro_envio` que o emissor disse não ter (ou que a autoridade não recebeu): emitir de novo reenvia ESTA
   * nota com a mesma referência e o mesmo conteúdo (sem nota em dobro), em vez de criar uma tentativa nova.
   */
  sameReferenceResend?: boolean;
  /** Só no detalhe, quando a última tentativa foi recusada por atraso. */
  lateReceipt?: FiscalLateReceipt;
}

/** F4-SRV-TELAS: IBS (UF + município) e CBS destacados, em centavos inteiros. */
export interface FiscalReformTaxes {
  ibsCents: number;
  cbsCents: number;
}

export interface FiscalDocumentEvent {
  id: string;
  documentId: string;
  kind: FiscalDocumentEventKind;
  sequence: number;
  result: FiscalDocumentEventResult;
  statusBefore: CanonicalFiscalStatus | null;
  statusAfter: CanonicalFiscalStatus | null;
  protocol: string | null;
  providerStatus: string | null;
  httpStatus: number | null;
  errorCode: string | null;
  message: string | null;
  actorId: string;
  actorKind: 'pessoa' | 'sistema';
  occurredAt: string;
}

/* ------------------------------------------------------------------------------------------------
 * Linha gravada (o repositório devolve isto; o serviço monta o `FiscalDocumentV2`)
 * ---------------------------------------------------------------------------------------------- */

export interface FiscalDocumentRow extends Omit<FiscalDocumentV2, 'legallyValid'> {
  tenantId: string;
  companyId: string;
  issueIdempotencyKeyHash: string;
  issueRequestHash: string;
  providerHttpStatus: number;
  providerResponse: Record<string, unknown>;
  rowVersion: number;
  /** F4-E1: SHA-256 da chave e do pedido de cancelamento (idempotência; nunca a chave em claro). */
  cancelIdempotencyKeyHash?: string | null;
  cancelRequestHash?: string | null;
  /**
   * F4-FIX-DS-D (item 7): identidade da conexão/credencial do emissor usada no ENVIO (gravada na reserva, imutável).
   * `null` = nota anterior a esta coluna (nada comprova a conexão: o "não encontrado" não tira da incerteza).
   */
  providerConnectionRef?: string | null;
  /**
   * F4-E5: só na RESERVA (entrada do repositório): o corpo EXATO da primeira transmissão já CIFRADO pelo cofre
   * (`provider-request-vault.ts`). Nenhuma leitura devolve este campo (só `findProviderRequest`, para o reenvio). `null` =
   * sem cofre, corpo grande demais ou nota anterior à coluna: a reemissão vira tentativa nova.
   */
  providerRequest?: Record<string, unknown> | null;
  /** F4-E5: o corpo da primeira transmissão está guardado (a leitura não traz o corpo; o reenvio o busca à parte). */
  providerRequestStored?: boolean;
}

/** O que muda numa transição (estado e prova); tudo o mais é imutável depois da reserva. */
export interface FiscalDocumentOutcomePatch {
  status: CanonicalFiscalStatus;
  providerStatus: string;
  providerHttpStatus: number;
  providerResponse: Record<string, unknown>;
  accessKey: string | null;
  number: string | null;
  series: string | null;
  verificationCode: string | null;
  protocol: string | null;
  authorizedAt: string | null;
  processedAt: string | null;
  authorityStatusCode: string | null;
  authorityEnvironment: '1' | '2' | null;
  rejection: FiscalRejection | null;
  pendingSince: string | null;
  nextCheckAt: string | null;
  checkCount: number;
  alertAt: string | null;
  lastCheckedAt: string | null;
  /** F4-E1: ausente = não muda. Só com `cancelada` (instante do registro do evento). */
  cancelledAt?: string | null;
  /** F4-E1: ausente = não muda; `null` limpa (pedido que não chegou ao emissor pode ser refeito com a mesma chave). */
  cancelRequest?: { keyHash: string; requestHash: string } | null;
  /** F4-E5: apaga o corpo guardado (a nota saiu da incerteza: retenção LGPD). Ausente = não muda. */
  clearProviderRequest?: boolean;
}

export interface FiscalDocumentListQuery {
  /** Data do fato (AAAA-MM-DD), inclusivo. */
  from?: string;
  to?: string;
  type?: FiscalDocumentType;
  /** F4-SRV-TELAS: vários modelos de uma vez (a aba "Serviço (NFS-e)" pede `nfse` e `nfse_nacional`). Junto com `type`, valem os dois. */
  types?: FiscalDocumentType[];
  status?: CanonicalFiscalStatus;
  establishmentId?: string;
  recipientPartyId?: string;
  /** Referência, número, chave, id da origem ou nome do cliente (nunca de pessoa anonimizada ou excluída). */
  search?: string;
  /** FIX-CODEX-O6 (D2): só as notas deste ambiente (lista e contadores). Sem ele, a lista traz todos e os contadores um só. */
  environment?: FiscalEnvironment;
  /** FIX-O9 (item 11): só as notas desta operação de origem (originId exige originKind). */
  originKind?: FiscalOriginKind;
  originId?: string;
  limit?: number;
  offset?: number;
}

export type FiscalDocumentStatusGroup = 'pendentes' | 'autorizadas' | 'canceladas' | 'rejeitadas';

/**
 * Totalizadores da lista, todos do servidor. Quantidades e valores por grupo contam com os MESMOS filtros da lista menos o
 * estado (o "Total do período" soma os quatro grupos); `reformTaxesCents` soma o IBS e a CBS destacados das notas que batem
 * com TODOS os filtros (inclusive o estado), como `total` da lista.
 */
export type FiscalDocumentCounters = Record<FiscalDocumentStatusGroup, number> & {
  amountsCents: Record<FiscalDocumentStatusGroup | 'total', number>;
  reformTaxesCents: FiscalReformTaxes;
  /** FIX-CODEX-O6 (D2): o ÚNICO ambiente somado nos contadores (o pedido, ou o mais real presente); `null` = nenhuma nota. */
  environment: FiscalEnvironment | null;
  /** Ambientes com nota nos filtros que ficaram FORA dos contadores (do mais real ao menos real). */
  otherEnvironments: FiscalEnvironment[];
};

export interface FiscalDocumentList {
  items: FiscalDocumentV2[];
  total: number;
  counters: FiscalDocumentCounters;
}

/* ------------------------------------------------------------------------------------------------
 * Contexto e portas
 * ---------------------------------------------------------------------------------------------- */

export interface FiscalScope {
  tenantId: string;
  companyId: string;
}

/** Quem age. `ownOnly` = perfil com "só os seus" em `fiscal` (a rota decide; o serviço falha fechado). */
export interface FiscalActorContext extends FiscalScope {
  actorId: string;
  actorKind: 'pessoa' | 'sistema';
  requestId?: string;
  ownOnly: boolean;
  /** Alcance sobre a pessoa escolhida agora (`partyReach`). Sem ele: sistema, com a pessoa de um documento já aceito. */
  reachesParty?: PartyReach | undefined;
  /** Trilha na MESMA transação da mudança (`fiscal.issue.*`). */
  audit(event: FiscalAuditEventInput, tx: unknown): Promise<void>;
}

export interface FiscalAuditEventInput {
  action: string;
  resource: 'fiscal_document';
  recordId: string;
  summary: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}

/** Dados da operação de origem, lidos no servidor (nunca do navegador). H1 implementa venda, contrato e PDV. */
export interface FiscalOriginSnapshot {
  kind: FiscalOriginKind;
  id: string;
  /** Dono da operação (vendedor da venda; quem lançou a manual). */
  ownerUserId: string;
  /** Data do fato gerador no fuso do estabelecimento (AAAA-MM-DD). */
  factDate: string;
  /** Instante (ISO) em que o SERVIDOR gravou a venda confirmada, que ninguém edita; a data do fato é digitada. Ausente = a origem não tem esse registro. */
  recordedAt?: string;
  /** Venda do caixa: o dia em que o servidor prova que ela já existia, no fuso do caixa (`pos/pos-sale-day.ts`); vale no lugar de `recordedAt`. */
  recordedOn?: string;
  recipientPartyId: string | null;
  referencedDocumentId: string | null;
  /** Corpo da operação para o compositor (itens, valores); opaco para o serviço. */
  payload: Readonly<Record<string, unknown>>;
}

/** Quem pede a leitura. `ownOnly`: o perfil só alcança as próprias operações. */
export type FiscalOriginActor = { readonly actorId: string; readonly ownOnly?: boolean; readonly reachesParty?: PartyReach | undefined };

export interface FiscalOriginReader {
  read(tx: unknown, scope: FiscalScope, origin: { kind: FiscalOriginKind; id: string }, actor: FiscalOriginActor): Promise<FiscalOriginSnapshot>;
}

/**
 * Compositor do documento (C3/C4/C5 implementam): resolve perfil e regras na data do fato, calcula, monta o corpo do
 * provedor (centavos e ppm) e devolve o `previewHash` da mesma prévia que a tela mostrou.
 */
export interface FiscalDocumentComposition {
  previewHash: string;
  /** Modo da composição do preço da operação (R27-B6); ausente = a operação não tem composição. */
  priceMode?: PriceTaxMode;
  calculation: TaxCalculationSnapshotInput;
  totals: FiscalDocumentTotals;
  document: ProviderDocument;
  /** Cidade IBGE do estabelecimento (roteador). */
  cityIbge: string | null;
}

/**
 * F4-FIX-O15 (item 5 da auditoria da M9): o que o compositor precisa perguntar ao EMISSOR (HTTP, até o tempo-limite dele) e que
 * por isso é lido ANTES de abrir a transação do banco — nenhuma conexão fica presa esperando o emissor. Só sim/não e listas
 * curtas, nunca credencial nem número de registro.
 */
export interface FiscalComposePreflight {
  /**
   * CT-e/MDF-e: o open_notas_br declara o RNTRC do transportador no cofre para o estabelecimento (ONB-073/ONB-T29).
   * FIX-O16: `EMITTER_UNAVAILABLE` = não foi possível perguntar agora (bloqueia com mensagem própria).
   */
  openNotasRntrcConfigured?: EmitterDeclaration;
  /** DC-e: papéis credenciados que o emissor declara (ONB-181); `null` = não informou (pendente); FIX-O16: `EMITTER_UNAVAILABLE`. */
  dceRoles?: readonly string[] | null | EmitterUnavailable;
}

export interface FiscalDocumentComposer {
  compose(tx: unknown, input: {
    scope: FiscalScope; actorId: string; origin: FiscalOriginSnapshot; type: FiscalDocumentType; purpose: FiscalPurpose; establishmentId: string; knownAt: Date;
    /** FIX-O15: o que o `preflight` leu do emissor antes da transação (ausente = o compositor pergunta ele mesmo). */
    preflight?: FiscalComposePreflight;
  }): Promise<FiscalDocumentComposition>;
  /** FIX-O15: leitura do emissor fora da transação, pelo modelo e estabelecimento da emissão. Ausente = nada a perguntar. */
  preflight?(scope: FiscalScope, input: { type: FiscalDocumentType; establishmentId: string }): Promise<FiscalComposePreflight>;
}

/** Repositório do snapshot do cálculo (C1). */
export interface FiscalCalculationSink {
  insert(tx: unknown, snapshot: TaxCalculationSnapshotInput): Promise<{ id: string; replay: boolean }>;
  /** O cálculo gravado: a devolução autorizada lê dele quanto é tributo, e a nova tentativa, o que foi vendido. Sem ele, a nova tentativa conta como nota nova. */
  get?(tx: unknown, scope: FiscalScope, id: string): Promise<{ result: TaxCalculationSnapshotInput['result'] } | null>;
}

/** Provedor + contexto da chamada (credencial decifrada só para a chamada). O roteador da D5 implementa. */
export interface ResolvedFiscalProvider {
  client: FiscalProviderClientV2;
  providerId: FiscalProviderId;
  environment: FiscalEnvironment;
  context: ProviderContext;
}

export interface FiscalProviderResolver {
  forIssue(scope: FiscalScope, input: { type: FiscalDocumentType; establishmentId: string; cityIbge: string | null }): Promise<ResolvedFiscalProvider>;
  /** Consulta e eventos vão SEMPRE ao provedor e ambiente que emitiram. */
  forDocument(scope: FiscalScope, doc: Pick<FiscalDocumentV2, 'providerId' | 'environment' | 'establishmentId' | 'type'>): Promise<ResolvedFiscalProvider>;
}

/**
 * F4-E1 + G1: gancho "depois da transição, arquivar" (XML autorizado, PDF e XML do evento de cancelamento). Implementado
 * por `FiscalArchiveService.archiveAfterTransition`; nunca lança (a rotina `arquivo-fiscal-pendente` tenta de novo).
 */
export interface FiscalArchiveAfterTransitionPort {
  archiveAfterTransition(
    scope: FiscalScope,
    documentId: string,
    options: { audit: (scope: FiscalScope, event: FiscalAuditEventInput, tx: unknown) => Promise<void> },
  ): Promise<boolean>;
}

/**
 * F4-E1 / ADR-0006 §2.4: efeitos do cancelamento homologado na MESMA transação que grava `cancelada`. A H4 liga a
 * reversão das retenções (`reverseWithholding`); cancelar a nota NÃO cancela o título (a venda pode ser refaturada).
 */
export interface FiscalCancellationEffectsPort {
  onCancelled(tx: unknown, scope: FiscalScope, input: { fiscalDocumentId: string; reason: 'nota_cancelada'; protocol: string | null; cancelledAt: string }): Promise<void>;
}

/**
 * F4-E4 / ADR-0006 §2.4: efeito da nota de DEVOLUÇÃO quando ela vira `autorizada` (envio ou reconsulta), na MESMA transação
 * que grava o estado. Chamado uma vez por nota (só na entrada em `autorizada`); a H4 liga o financeiro (`recordReturn`).
 */
export interface FiscalReturnEffectsPort {
  /** `taxes`: quanto do valor da nota é tributo cobrado do cliente, pelo cálculo gravado dela. */
  onReturnAuthorized(tx: unknown, scope: FiscalScope, document: FiscalDocumentV2, taxes?: CollectedTaxes): Promise<void>;
}

/** Cota de notas do plano (a mesma porta do caminho antigo, `fiscal-focus.service.ts`, D18). */
export interface FiscalIssueQuotaPort {
  /** `concludesExisting`: devolução ou nova tentativa de nota já criada; segue sem assinatura, dentro da cota do plano que a empresa tinha. */
  assertAvailable(scope: FiscalScope, options?: { concludesExisting?: boolean }): Promise<void>;
  consume(scope: FiscalScope, options?: { concludesExisting?: boolean }): Promise<void>;
  refund(scope: FiscalScope): Promise<void>;
}

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem com a próxima ação)
 * ---------------------------------------------------------------------------------------------- */

const ERRORS = {
  FISCAL_DOCUMENT_NOT_FOUND: { status: 404, message: 'Nota fiscal não encontrada nesta empresa. Confira a lista de notas.' },
  FISCAL_DOCUMENT_ALREADY_ISSUED: {
    status: 409,
    message: 'Esta operação já tem uma nota fiscal em andamento ou autorizada. Abra a nota existente; para emitir outra, cancele a atual primeiro.',
  },
  // PEND-226: a nota da venda saiu por outro sistema, ou ela é dispensada de nota.
  FISCAL_SALE_MARKED: {
    status: 409,
    message: 'Esta venda está marcada para não ter nota pelo DZ23: a nota saiu por outro sistema ou a venda é dispensada de nota. Para emitir por aqui, '
      + 'desfaça a marcação na lista de vendas sem nota. Nada foi enviado.',
  },
  FISCAL_SALE_MARK_UNDONE: {
    status: 409,
    message: 'Esta venda já esteve marcada para não ter nota pelo DZ23, e a marcação foi desfeita. Confira se não há nota dela em outro sistema e emita à mão. '
      + 'Nada foi enviado.',
  },
  FISCAL_IDEMPOTENCY_CONFLICT: {
    status: 409,
    message: 'Esta chave de envio já foi usada com outros dados. Atualize a tela e emita de novo (uma chave nova é gerada).',
  },
  // F4-PEND-SRV (item 6): o prefixo da emissão automática não vale em emissão de pessoa.
  FISCAL_IDEMPOTENCY_KEY_RESERVED: {
    status: 400,
    message: 'Chave de envio inválida: o começo "auto:" é reservado à emissão automática. Atualize a tela e emita de novo (uma chave nova é gerada).',
  },
  FISCAL_PREVIEW_STALE: {
    status: 409,
    message: 'A operação mudou depois da prévia dos impostos. Abra a prévia de novo, confira os valores e confirme.',
  },
  FISCAL_RETRY_NOT_ALLOWED: {
    status: 409,
    message: 'Só dá para tentar de novo uma nota rejeitada, denegada ou que não chegou ao emissor. Nota em processamento ou incerta é reconsultada, nunca reenviada.',
  },
  FISCAL_RETRY_SUPERSEDED: {
    status: 409,
    message: 'Esta tentativa já foi substituída por uma tentativa mais nova. Abra a nota mais recente desta operação.',
  },
  FISCAL_DOCUMENT_MODEL_WITHOUT_ENGINE: {
    status: 409,
    message: 'Este modelo de documento ainda não tem emissor no DZ23 (arquitetura pronta, sem motor). Nada foi enviado.',
  },
  FISCAL_DOCUMENT_TYPE_INVALID: { status: 400, message: 'Modelo de nota inválido. Use nfe, nfce, nfse, nfse_nacional, cte, cteos, cte_simplificado, mdfe, dce, nfcom ou nfgas.' },
  FISCAL_ORIGIN_NOT_FOUND: { status: 404, message: 'A operação de origem não foi encontrada nesta empresa. Confira a venda, o contrato ou o lançamento.' },
  FISCAL_ORIGIN_KIND_NOT_AVAILABLE: {
    status: 409,
    message: 'A emissão a partir deste tipo de operação ainda não está ligada. Use a emissão manual ou aguarde a ligação com vendas, contratos e PDV.',
  },
  FISCAL_ENGINE_NOT_READY: {
    status: 409,
    message: 'O cálculo dos impostos desta nota ainda não está pronto no DZ23. Nada foi enviado; a emissão fica disponível quando o cálculo for ligado.',
  },
  FISCAL_ESTABLISHMENT_NOT_FOUND: { status: 404, message: 'Estabelecimento não encontrado nesta empresa. Confira em Configurações fiscais.' },
  FISCAL_TRANSITION_FORBIDDEN: { status: 409, message: 'Esta mudança de situação da nota não é permitida. A situação atual foi mantida.' },
  FISCAL_DOCUMENT_CONCURRENT_UPDATE: { status: 409, message: 'A nota mudou enquanto o DZ23 consultava. Atualize a tela para ver a situação mais recente.' },
  FISCAL_PROVIDER_UNAVAILABLE: { status: 503, message: 'O emissor fiscal não respondeu. A situação da nota foi mantida; o DZ23 vai consultar de novo automaticamente.' },
} as const;

export type FiscalIssuanceErrorCode = keyof typeof ERRORS;
export const FISCAL_ISSUANCE_ERROR_CODES = Object.keys(ERRORS) as FiscalIssuanceErrorCode[];

export function fiscalIssuanceErrorStatus(code: FiscalIssuanceErrorCode): number {
  return ERRORS[code].status;
}

export class FiscalIssuanceError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: FiscalIssuanceErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'FiscalIssuanceError';
    this.statusCode = ERRORS[code].status;
  }
}

/** Modelo do catálogo que não está entre os 11 com motor. */
export type FiscalModelWithoutEngine = Exclude<FiscalDocumentModel, DocumentKind>;
