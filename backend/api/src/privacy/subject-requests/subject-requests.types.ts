import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { PartyDocument, PartyKind, PartyRole, PartyScope } from '../../parties/index.js';
import type { RetentionPolicyClass } from '../retention/retention-policy.js';

/**
 * F2-H3: LGPD do titular (cliente, fornecedor ou transportadora) — pedidos (LGPD art. 18), exportação
 * dos dados pessoais e anonimização com guarda legal do mínimo (art. 16, I). Tabelas
 * `privacy_subject_requests` e `privacy_retention_records` (migração 20261202001700_f2_lgpd_titular.sql).
 *
 * A LGPD do PRÓPRIO usuário do sistema continua em `plugins/public-privacy.ts` (`privacy_erasure_requests`).
 */

export const SUBJECT_REQUEST_TYPES = ['confirmacao', 'acesso', 'correcao', 'anonimizacao', 'portabilidade', 'eliminacao', 'revogacao_consentimento'] as const;
export type SubjectRequestType = (typeof SUBJECT_REQUEST_TYPES)[number];

export const SUBJECT_REQUEST_STATUSES = ['aberto', 'em_andamento', 'concluido', 'recusado'] as const;
export type SubjectRequestStatus = (typeof SUBJECT_REQUEST_STATUSES)[number];

export const SUBJECT_REQUEST_CHANNELS = ['email', 'telefone', 'whatsapp', 'presencial', 'carta', 'formulario', 'outro'] as const;
export type SubjectRequestChannel = (typeof SUBJECT_REQUEST_CHANNELS)[number];

/** Tipos de pedido que autorizam anonimizar o cadastro. */
export const ANONYMIZING_REQUEST_TYPES: readonly SubjectRequestType[] = ['anonimizacao', 'eliminacao'];

/** Prazo de resposta (dias corridos a partir da abertura; LGPD art. 19, II). O banco confere o mesmo. */
export const SUBJECT_REQUEST_DUE_DAYS = 15;
/** "Vencendo": em aberto com prazo em até 3 dias (inclui os já vencidos). */
export const SUBJECT_REQUEST_DUE_SOON_DAYS = 3;
/**
 * F3-GUARDA: base legal do PEDIDO (privacy_subject_requests.legal_basis). O prazo e a base legal de cada registro guardado
 * vêm da classe documental (`../retention/retention-policy.ts`, matriz de guarda); a constante de "5 anos para tudo"
 * (FISCAL_RETENTION_YEARS) saiu.
 */
export const ANONYMIZATION_LEGAL_BASIS = 'LGPD art. 16, I — guarda para cumprimento de obrigação legal ou regulatória, pelo prazo de cada classe documental (matriz de guarda)';

export type SubjectScope = PartyScope;

export interface SubjectRequest {
  id: string;
  protocol: string;
  partyId: string | null;
  requesterName: string;
  channel: SubjectRequestChannel;
  type: SubjectRequestType;
  status: SubjectRequestStatus;
  details: string | null;
  openedAt: string;
  dueAt: string;
  response: string | null;
  legalBasis: string | null;
  completedAt: string | null;
  completedBy: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  /** SEG-13: o cadastro já foi limpo, mas falta apagar a memória da Sofia ou um arquivo; o sistema tenta de novo sozinho. */
  erasePending?: true;
  /** SEG-13: quantas conversas ou registros esperam alguém dizer se são da pessoa; o pedido só é concluído sem nenhum. */
  pendingDoubts?: number;
  /** R-SEG-19: há processo aberto ligado à pessoa; nada mais é apagado até ele ser encerrado ou alguém decidir seguir. */
  legalHold?: {
    since: string;
    /** Texto pronto para responder ao titular. */
    notice: string;
    /** Só para quem decide os pedidos (`privacy_requests.approve`): os processos que seguram o apagamento agora. */
    reasons?: LegalHoldReason[];
    holds?: HoldSummary[];
  };
}

/* SEG-13: o que pode ser da pessoa, mas não dá para ter certeza. */
export type EraseDoubtKind = 'conversa' | 'telefone' | 'registro';
export type EraseDoubtReason = 'outro_cadastro' | 'numero_parecido' | 'numero_digitado' | 'numero_informado' | 'guarda' | 'telefone_ilegivel' | 'sem_empresa';
export type EraseDoubtDecision = 'apagar' | 'manter';

/** Uma dúvida como a tela mostra a quem decide. */
export interface EraseDoubt {
  id: string;
  kind: EraseDoubtKind;
  reason: EraseDoubtReason;
  /** O número da conversa ou o telefone do cadastro como está escrito. */
  phone: string | null;
  /** Nome de quem escreveu, como está na conversa. */
  name: string | null;
  channel: string | null;
  lastMessageAt: string | null;
  /** Mensagens da conversa ou, em `registro`, quantas linhas. */
  count: number;
  /** Há processo aberto agora: só dá para apagar depois que ele for encerrado. */
  waiting: boolean;
}

export const LEGAL_HOLD_REASONS = ['processo_judicial', 'processo_administrativo', 'fiscalizacao', 'parcelamento_fiscal', 'outro'] as const;
export type LegalHoldReason = (typeof LEGAL_HOLD_REASONS)[number];

/** Processo registrado para a pessoa (ou para um documento dela): enquanto aberto, segura a guarda e o apagamento. */
export interface LegalHold {
  id: string;
  partyId: string | null;
  reason: LegalHoldReason;
  /** Número do processo ou outra referência da empresa. */
  reference: string | null;
  createdAt: string;
  createdBy: string;
  releasedAt: string | null;
  releasedBy: string | null;
}

/** O processo como aparece no pedido que espera. */
export type HoldSummary = Pick<LegalHold, 'id' | 'reason' | 'reference' | 'createdAt'>;

/** O que o pedido já esperou por causa de processo. */
export interface EraseSuspension {
  partyId: string;
  reasons: LegalHoldReason[];
  /** Processos que seguravam o pedido na última conferência. */
  holdIds: string[];
  suspendedAt: string;
  resumedAt: string | null;
  /** Processos citados na decisão de seguir: só estes não seguram mais. */
  decidedHolds: string[];
}

/** Não diz que existe processo: ele pode correr em segredo. */
export function legalHoldNotice(protocol: string): string {
  return `Recebemos o seu pedido ${protocol}. Parte dos seus dados precisa ficar guardada agora por exigência legal (LGPD, art. 16, I), e por isso o apagamento está aguardando. Assim que essa exigência terminar, o apagamento continua e você recebe a resposta final.`;
}

/** Pedido na fila, com o prazo já calculado para a tela. */
export interface SubjectRequestListItem extends SubjectRequest {
  /** Dias até o prazo (negativo = vencido), arredondado para cima. */
  daysToDue: number;
  /** Em aberto e com prazo em até 3 dias (inclui vencidos). */
  dueSoon: boolean;
}

export interface NewSubjectRequest {
  id: string;
  protocol: string;
  partyId: string | null;
  requesterName: string;
  channel: SubjectRequestChannel;
  type: SubjectRequestType;
  details: string | null;
  openedAt: Date;
  dueAt: Date;
  idempotencyKey: string | null;
  actorId: string;
}

export interface SubjectRequestClose {
  status: Extract<SubjectRequestStatus, 'concluido' | 'recusado'>;
  response: string;
  legalBasis?: string;
  partyId?: string;
  at: Date;
  actorId: string;
}

export interface SubjectRequestListQuery {
  /** Um pedido só, em qualquer situação: a tela aberta relê o dela mesmo que ele saia do filtro. */
  id?: string;
  status?: SubjectRequestStatus;
  type?: SubjectRequestType;
  partyId?: string;
  /** "Só os seus": só os pedidos que esta pessoa registrou. */
  createdBy?: string;
  /** Só em aberto com prazo até agora + N dias (inclui vencidos). */
  dueWithinDays?: number;
  /** SEG-13: só os com (ou só os sem) apagamento incompleto. */
  erasePending?: boolean;
  page: number;
  pageSize: number;
}

/** O mínimo da pessoa que o pedido, a exportação e a anonimização precisam (inclui excluída e anonimizada). */
export interface PrivacyParty {
  id: string;
  name: string;
  roles: PartyRole[];
  ownerId: string;
  document: PartyDocument | null;
  anonymizedAt: string | null;
}

export interface SaleSnapshot {
  id: string;
  kind: 'orcamento' | 'pedido' | 'venda';
  status: string;
  /** AAAA-MM-DD. */
  issueDate: string;
}

export interface ReceivableSnapshot {
  id: string;
  /** Situação gravada no título (`paga`, `cancelada`, `aberta`, `vencida`, ...). */
  status: string;
  /** AAAA-MM-DD do vencimento, quando houver. */
  dueDate: string | null;
  /** ISO de criação, quando houver. */
  createdAt: string | null;
}

/**
 * F2-FIX11: contrato recorrente da pessoa (para o plano de guarda). `billings` = cobranças geradas
 * (o maior entre o contador do contrato e as cobranças `gerada` da lista).
 */
export interface ContractSnapshot {
  id: string;
  /** Número do contrato (F2-FIX12: vai no 409 de contrato ativo, para a pessoa achar qual encerrar). */
  number: number;
  status: string;
  deleted: boolean;
  billings: number;
  /** AAAA-MM-DD do vencimento da última cobrança gerada, quando houver. */
  lastBillingDate: string | null;
}

/**
 * F3-H1: fontes da guarda do financeiro novo (razão da F3). Cada título, linha de extrato e Pix Automático da
 * pessoa guarda o nome e o documento que saem das telas, pelo prazo da classe (F3-GUARDA: título e extrato até 31/12
 * do 5º ano depois do fato, no mínimo; extrato conciliado segue o título; Pix Automático pela classe do contrato).
 */
export const FINANCE_RETENTION_SOURCES = ['fin_document', 'fin_bank_transaction', 'fin_pix_mandate'] as const;
export type FinanceRetentionSource = (typeof FINANCE_RETENTION_SOURCES)[number];

export type RetentionSource = 'sales_document' | 'receivable' | 'sales_contract' | FinanceRetentionSource;

export interface RetentionPlanItem {
  source: RetentionSource;
  sourceId: string;
  retainedName: string;
  retainedDocument: PartyDocument | null;
  /** AAAA-MM-DD. */
  retentionUntil: string;
  /** F3-GUARDA: classe da matriz de guarda (a do banco confere com a fonte). */
  policyClass: RetentionPolicyClass;
  /** F3-GUARDA: versão da política usada no cálculo. */
  policyVersion: number;
  /** F3-GUARDA: base legal DA CLASSE (vai para privacy_retention_records.legal_basis). */
  legalBasis: string;
}

export interface RetentionRecord extends RetentionPlanItem {
  requestId: string;
  partyId: string;
}

/* ------------------------------------------------------------------------------------------------
 * F3-H1: financeiro novo (razão da F3)
 * ---------------------------------------------------------------------------------------------- */

/** Título da pessoa no razão (a receber ou a pagar), para o bloqueio e a guarda. */
export interface FinanceDocumentSnapshot {
  id: string;
  direction: 'receber' | 'pagar';
  /** ativo, cancelado ou renegociado. */
  status: string;
  /** Parcelas abertas ou pagas em parte (de qualquer situação do título: falha fechada). */
  openInstallments: number;
  /** AAAA-MM-DD do fato mais recente: competência, vencimentos e baixas (guarda a mais, nunca a menos). */
  factDate: string;
}

/**
 * Linha de extrato da pessoa: pelo documento, pela conciliação ou (F3-FIX7a: só para mascarar, nunca para exportar)
 * pelo nome sem documento quando não há homônimo na empresa.
 */
export interface FinanceBankTransactionSnapshot {
  id: string;
  /** AAAA-MM-DD. */
  postedOn: string;
  /** Como veio do banco (é o que sai das telas e fica na guarda). */
  counterpartyName: string | null;
  counterpartyDocument: string | null;
  /**
   * F3-GUARDA: fato (AAAA-MM-DD) de cada título conciliado com a linha (conciliação não desfeita). A linha conciliada
   * segue a guarda do título (classe 3 → classe 1). Ausente = nenhum.
   */
  linkedFactDates?: string[];
}

/** O financeiro da pessoa lido na transação da anonimização (pessoa travada), antes de qualquer gravação. */
export interface FinanceSnapshot {
  documents: FinanceDocumentSnapshot[];
  /** Cobranças criando ou ativas das parcelas da pessoa. */
  activeCharges: number;
  /** Pix Automático criando, aguardando autorização ou ativo. */
  activePixMandates: number;
  /** Pagamentos que não acharam título (E5), ainda pendentes, das parcelas da pessoa. */
  pendingUnappliedPayments: number;
  bankTransactions: FinanceBankTransactionSnapshot[];
  /** Pix Automático da pessoa (todos): `factDate` = início, fim, autorização ou cancelamento, o mais recente. */
  pixMandates: Array<{ id: string; factDate: string }>;
  /**
   * F3-FIX7a: linhas sem documento só com o nome igual ao dela que NÃO entram (há outra pessoa com o mesmo nome na
   * empresa, no cadastro ou já anonimizada): ficam como estão e a resposta do pedido registra quantas (ausente = 0).
   */
  ambiguousBankTransactions?: number;
}

export const EMPTY_FINANCE_SNAPSHOT: Readonly<FinanceSnapshot> = Object.freeze({
  documents: [], activeCharges: 0, activePixMandates: 0, pendingUnappliedPayments: 0, bankTransactions: [], pixMandates: [],
}) as Readonly<FinanceSnapshot>;

/** Pendências do financeiro que recusam a anonimização (409 PARTY_HAS_OPEN_FINANCE, em `details`). */
export interface OpenFinanceSummary {
  openReceivables: number;
  openPayables: number;
  activeCharges: number;
  activePixMandates: number;
  pendingUnappliedPayments: number;
}

/** O que a função dz23_private.f3_anonymize_party_finance mexeu (só contagens, sem dado pessoal). */
export interface FinanceAnonymizationCounts {
  /** Títulos da pessoa com retention_until gravado. */
  documents: number;
  /** Títulos com a descrição ou a observação trocada pelo rótulo (citavam a pessoa). */
  documentTexts: number;
  /** Linhas do razão com a descrição trocada pelo rótulo (valores intactos). */
  ledgerEntries: number;
  /** Cobranças com o pagador trocado por { anonymized, protocol }. */
  charges: number;
  bankTransactions: number;
  pixMandates: number;
  /** Regras aprendidas da conciliação desligadas e sem o nome. */
  reconciliationRules: number;
  /** Linhas de planilha (alvo finance-titles, C7) esvaziadas. */
  importRows: number;
  /** Preferências da régua apagadas (E7; as mensagens não guardam destinatário nem texto). */
  dunningPreferences: number;
  /** F3-FIX4 (H1): boletos do DDA da pessoa com nome e documento do beneficiário trocados pelo rótulo (guarda da classe 1, F3-GUARDA). */
  ddaBoletos: number;
}

export const EMPTY_FINANCE_COUNTS: Readonly<FinanceAnonymizationCounts> = Object.freeze({
  documents: 0, documentTexts: 0, ledgerEntries: 0, charges: 0, bankTransactions: 0, pixMandates: 0,
  reconciliationRules: 0, importRows: 0, dunningPreferences: 0, ddaBoletos: 0,
});

/**
 * F4-H5: as notas fiscais (v2) em que a pessoa é a destinatária, lidas na transação da anonimização. `factDate` = dia da
 * autorização (ou o fato, sem autorização): a guarda da classe 5 conta dele.
 */
export interface FiscalSnapshot {
  documents: Array<{ id: string; status: string; factDate: string }>;
  /** Notas da pessoa ainda em trânsito (rascunho, enviando, processando, incerta, contingência, cancelamento pendente). */
  pendingDocuments: number;
}

export const EMPTY_FISCAL_SNAPSHOT: Readonly<FiscalSnapshot> = Object.freeze({ documents: [], pendingDocuments: 0 }) as Readonly<FiscalSnapshot>;

/** O que a função dz23_private.f4_anonymize_party_fiscal mexeu (só contagens). A nota e o XML nunca mudam. */
export interface FiscalAnonymizationCounts {
  /** Notas da pessoa que ficam como estão (guarda fiscal). */
  documents: number;
  /** Corpos cifrados da 1ª transmissão apagados. */
  providerRequests: number;
  /** Envios ao cliente com o e-mail mascarado trocado por "removido (LGPD)". */
  deliveries: number;
  /** Pendências da emissão automática com o nome/documento trocados. */
  autoIssuePendings: number;
}

export const EMPTY_FISCAL_COUNTS: Readonly<FiscalAnonymizationCounts> = Object.freeze({ documents: 0, providerRequests: 0, deliveries: 0, autoIssuePendings: 0 });

/**
 * FIX-O11D (REQ-F5-121): o que as funções dz23_private.f5_privacy_pos_consumer_texts / f5_anonymize_party_pos alcançaram no PDV
 * (só contagens). A venda, os itens, os pagamentos e o corpo guardado da sincronização ficam (guarda legal); só a observação livre
 * (onde o caixa pode ter digitado nome, CPF, e-mail ou telefone do consumidor) tem esses dados trocados.
 */
export interface PosAnonymizationCounts {
  /** Vendas do PDV da pessoa (`pos_sales.client_id`), todas guardadas. */
  posSales: number;
  /** Vendas feitas sem internet e sincronizadas (`pos_offline_sales`, pelo `clientId` do corpo), todas guardadas. */
  offlineSales: number;
  /** Vendas do PDV com a observação redigida. */
  posSalesRedacted: number;
  /** Corpos guardados da sincronização com a observação redigida (o resto do corpo e a impressão digital não mudam). */
  offlineSalesRedacted: number;
  /** SEG-13: motivos da decisão da venda sem internet redigidos. */
  approvalNotesRedacted: number;
}

export const EMPTY_POS_COUNTS: Readonly<PosAnonymizationCounts> = Object.freeze({ posSales: 0, offlineSales: 0, posSalesRedacted: 0, offlineSalesRedacted: 0, approvalNotesRedacted: 0 });

/** O que a unidade de trabalho grava na anonimização (plano já validado). */
export interface AnonymizationApply {
  partyId: string;
  /** F2-FIX11: nome antes da anonimização (para trocar no texto dos contratos com guarda). */
  previousName: string;
  previousDocument: PartyDocument | null;
  /** F2-FIX11: contratos com guarda (o resto da pessoa é limpo). */
  contracts: { retainedIds: string[] };
  anonymizedName: string;
  /** F3-H1: protocolo do pedido (a função do financeiro confere pessoa, nome e pedido por ele). */
  protocol: string;
  partyRetentionUntil: string | null;
  retention: RetentionRecord[];
  at: Date;
  actorId: string;
}

export interface AnonymizationOutcome {
  party: { id: string; name: string; anonymizedAt: string; retentionUntil: string | null };
  /** Quanto foi apagado/limpo em cada lugar (sem dado pessoal). */
  cleared: {
    addresses: number;
    contacts: number;
    creditChecks: number;
    importRows: number;
    opportunities: number;
    refreshedSearch: number;
    /** F2-FIX10: linhas antigas (workspace_records, cópia da E3) da pessoa limpas. */
    legacyRecords: number;
    /** F2-FIX10: eventos de atividade dessas linhas com o retrato limpo. */
    legacyActivityEvents: number;
    /** F2-FIX11: contratos da pessoa com o texto limpo (sem guarda) ou com o nome trocado (com guarda). */
    contracts: number;
    /** F2-FIX11: motivos de perda livres trocados por "Motivo removido (LGPD)". */
    lostReasons: number;
    /** F2-FIX12: linhas do histórico de etapas com o motivo livre trocado por "Motivo removido (LGPD)". */
    stageHistoryReasons: number;
    /** F2-FIX13: documentos de venda da pessoa com as observações limpas (orçamento) ou trocadas (venda/pedido). */
    salesDocuments: number;
    /** F2-FIX13: reajustes dos contratos da pessoa com a observação apagada. */
    contractAdjustments: number;
    /** F2-FIX16: links públicos dos orçamentos da pessoa revogados e/ou com a decisão redigida (nome, comentário, IP). */
    quoteLinks: number;
    /** F2-FIX16: envios do link por e-mail com o destinatário mascarado trocado por "removido (LGPD)". */
    quoteEmails: number;
    /** F2-FIX16: eventos da decisão pelo link com o motivo (nome e comentário digitados) trocado pelo genérico. */
    quoteDecisionEvents: number;
    /** F3-H1: o financeiro novo (títulos, razão, cobranças, extrato, Pix Automático, regras, planilha e régua). */
    finance: FinanceAnonymizationCounts;
    /** F4-H5: o fiscal (a nota e o XML ficam; só o que está fora do documento sai). */
    fiscal: FiscalAnonymizationCounts;
    /** FIX-O11D: o consumidor da venda do PDV (online e offline sincronizada). */
    pos: PosAnonymizationCounts;
  };
}

/* ------------------------------------------------------------------------------------------------
 * Exportação
 * ---------------------------------------------------------------------------------------------- */

export interface ExportSubject {
  id: string;
  kind: PartyKind;
  roles: PartyRole[];
  name: string;
  tradeName: string | null;
  document: PartyDocument | null;
  stateRegistration: string | null;
  stateRegistrationUf: string | null;
  municipalRegistration: string | null;
  /** F4-H5: NIF da pessoa estrangeira (DPS TSNIF) e o motivo de não ter NIF; `null` quando não há. */
  foreignTaxId: string | null;
  foreignTaxIdAbsenceReason: string | null;
  email: string | null;
  phone: string | null;
  mobile: string | null;
  birthDate: string | null;
  notes: string | null;
  tags: string[];
  active: boolean;
  deleted: boolean;
  anonymizedAt: string | null;
  retentionUntil: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ExportAddress {
  kind: string;
  postalCode: string | null;
  street: string | null;
  number: string | null;
  complement: string | null;
  district: string | null;
  city: string | null;
  cityIbge: string | null;
  state: string | null;
  country: string;
}

export interface ExportContact { name: string; role: string | null; email: string | null; phone: string | null; isBilling: boolean }
export interface ExportSale { id: string; kind: string; number: number; status: string; issueDate: string; totalCents: number }
export interface ExportReceivable { id: string; description: string | null; amountCents: number | null; dueDate: string | null; status: string }
export interface ExportContract { id: string; number: number; status: string; startDate: string | null }
export interface ExportOpportunity { id: string; title: string; status: string; contactName: string | null; createdAt: string }
export interface ExportCreditCheck { checkedAt: string; provider: string; riskBand: string; score: number | null; recommendation: string; legalBasis: string }
export interface ExportPrivacyRequest { protocol: string; type: string; status: string; openedAt: string }

/** F3-H1: seção `finance` da exportação (só da pessoa pedida). */
export interface ExportFinanceInstallment { id: string; number: number; dueDate: string; amountCents: number; paidCents: number; status: string }
export interface ExportFinanceTitle {
  id: string;
  direction: 'receber' | 'pagar';
  description: string;
  documentNumber: string | null;
  competenceDate: string;
  status: string;
  totalCents: number;
  retentionUntil: string | null;
  installments: ExportFinanceInstallment[];
}
export interface ExportFinanceSettlement { id: string; installmentId: string; kind: 'baixa' | 'estorno'; paidOn: string; totalCents: number; method: string }
export interface ExportFinanceCharge {
  id: string;
  installmentId: string;
  kind: string;
  status: string;
  amountCents: number;
  dueDate: string | null;
  paidAt: string | null;
  /** Retrato do pagador gravado na cobrança (depois da anonimização: { anonymized, protocol, ... }). */
  payer: Record<string, unknown>;
}
/** Mensagem da régua: só canal, situação e envio (o corpo nunca é guardado, E7). */
export interface ExportDunningMessage { channel: string; status: string; sentAt: string | null }
export interface ExportPixMandate {
  id: string;
  status: string;
  frequency: string;
  startDate: string;
  endDate: string | null;
  authorizedAt: string | null;
  cancelledAt: string | null;
}
export interface ExportBankTransaction {
  id: string;
  postedOn: string;
  amountCents: number;
  description: string;
  counterpartyName: string | null;
  counterpartyDocument: string | null;
}
export interface ExportFinance {
  titles: ExportFinanceTitle[];
  settlements: ExportFinanceSettlement[];
  charges: ExportFinanceCharge[];
  dunningMessages: ExportDunningMessage[];
  pixMandates: ExportPixMandate[];
  bankTransactions: ExportBankTransaction[];
}

/** F4-H5: seção `fiscal` da exportação (só da pessoa pedida; nunca o corpo enviado ao emissor nem o XML embutido). */
export interface ExportFiscalDocument {
  id: string;
  type: string;
  purpose: string;
  status: string;
  number: string | null;
  series: string | null;
  accessKey: string | null;
  /** AAAA-MM-DD do fato gerador. */
  factDate: string;
  authorizedAt: string | null;
  totalCents: number;
  environment: string | null;
  /** XML e PDF guardados: entregues sob pedido pela rota do arquivo fiscal (o JSON não embute o XML). */
  files: Array<{ id: string; kind: string }>;
}
/** Nota que a pessoa EMITIU contra a empresa (recebida pela distribuição DF-e), achada pelo documento dela. */
export interface ExportFiscalReceived { id: string; accessKey: string; issuerName: string | null; totalCents: number | null; issuedAt: string | null }
/** Envio da nota à pessoa: o e-mail só mascarado (o endereço em claro nunca é guardado). */
export interface ExportFiscalDelivery { documentId: string; recipientMask: string; outcome: string; sentAt: string }
export interface ExportFiscal {
  documents: ExportFiscalDocument[];
  received: ExportFiscalReceived[];
  deliveries: ExportFiscalDelivery[];
}

/**
 * FIX-O11D (REQ-F5-121): seção `serviceOrders` da exportação — as ordens de serviço em que a pessoa é a cliente: dados da OS,
 * itens, checklist, o aceite e a EXISTÊNCIA das fotos e do traço da assinatura só pela referência (id, tipo, SHA-256, tamanho);
 * nunca o caminho do arquivo no armazenamento (o arquivo sai sob pedido). FIX-PEND-88 (decisão da dona de 22/12/2026): traço e fotos ficam
 * guardados 5 anos depois do fechamento da OS (mesmo depois da anonimização) e são apagados no fim do prazo; purgedAt diz quando.
 */
export interface ExportServiceOrderItem { kind: string; description: string; qtyMilli: number; unitPriceCents: number; discountCents: number; totalCents: number }
export interface ExportServiceOrderChecklistAnswer { itemLabel: string; itemType: string; answer: boolean | string | number | null; answeredAt: string }
export interface ExportServiceOrderAcceptance {
  kind: string;
  signerName: string;
  signerDocument: string | null;
  signedAt: string;
  contentSha256: string;
  /** O anexo do traço (em `attachments`), quando o aceite foi assinado. */
  signatureAttachmentId: string | null;
  anonymizedAt: string | null;
}
export interface ExportServiceOrderAttachment {
  id: string; kind: string; mimeType: string; sizeBytes: number; sha256: string; createdAt: string; removedAt: string | null;
  /** FIX-PEND-88: quando o arquivo foi apagado ao fim da guarda (5 anos depois do fechamento da OS); nulo = ainda guardado. */
  purgedAt: string | null;
}
export interface ExportServiceOrder {
  id: string;
  number: string;
  status: string;
  equipmentDescription: string | null;
  equipmentSerial: string | null;
  reportedIssue: string;
  diagnosis: string | null;
  totalCents: number;
  cancelReason: string | null;
  createdAt: string;
  updatedAt: string;
  items: ExportServiceOrderItem[];
  checklist: ExportServiceOrderChecklistAnswer[];
  acceptance: ExportServiceOrderAcceptance | null;
  attachments: ExportServiceOrderAttachment[];
}

/** Tudo o que a exportação lê do banco (só da pessoa pedida). */
export interface PartyPersonalDataSource {
  party: ExportSubject;
  addresses: ExportAddress[];
  contacts: ExportContact[];
  sales: ExportSale[];
  receivables: ExportReceivable[];
  contracts: ExportContract[];
  opportunities: ExportOpportunity[];
  creditChecks: ExportCreditCheck[];
  importRows: number;
  privacyRequests: ExportPrivacyRequest[];
  auditEvents: number;
  /** F3-H1: o financeiro novo da pessoa (ausente = vazio). */
  finance?: ExportFinance;
  /** F4-H5: o fiscal da pessoa (ausente = vazio). */
  fiscal?: ExportFiscal;
  /** FIX-O11D: as ordens de serviço da pessoa (ausente = nenhuma). */
  serviceOrders?: ExportServiceOrder[];
}

/* ------------------------------------------------------------------------------------------------
 * Unidade de trabalho
 * ---------------------------------------------------------------------------------------------- */

export interface PrivacySubjectsStore<Tx = unknown> {
  /** Transação no escopo da empresa (RLS); o que falhar dentro desfaz tudo, auditoria junto. */
  transaction<T>(scope: SubjectScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
  /** FUSO-3: fuso da empresa (ano do protocolo e reservas de data da guarda). Sem ela (memória), o padrão do produto. */
  businessTimeZone?(tx: Tx, scope: SubjectScope): Promise<string>;
  /** Próximo número do protocolo do ano na empresa (trava a numeração até o fim da transação). */
  nextProtocolNumber(tx: Tx, scope: SubjectScope, year: number): Promise<number>;
  findByIdempotencyKey(tx: Tx | undefined, scope: SubjectScope, idempotencyKey: string): Promise<SubjectRequest | null>;
  insertRequest(tx: Tx, scope: SubjectScope, request: NewSubjectRequest): Promise<SubjectRequest>;
  /** `lock` = FOR UPDATE (dentro de transação). */
  getRequest(tx: Tx | undefined, scope: SubjectScope, id: string, lock?: boolean): Promise<SubjectRequest | null>;
  closeRequest(tx: Tx, scope: SubjectScope, id: string, close: SubjectRequestClose): Promise<SubjectRequest>;
  /** SEG-13: em andamento, ligado à pessoa: o cadastro já saiu e falta o que fica fora do banco. */
  startRequest(tx: Tx, scope: SubjectScope, id: string, input: { partyId: string; actorId: string }): Promise<SubjectRequest>;
  listRequests(scope: SubjectScope, query: SubjectRequestListQuery, now: Date): Promise<{ items: SubjectRequest[]; total: number }>;
  getParty(tx: Tx | undefined, scope: SubjectScope, partyId: string, lock?: boolean): Promise<PrivacyParty | null>;
  loadPersonalData(scope: SubjectScope, partyId: string): Promise<PartyPersonalDataSource | null>;
  /**
   * Vendas da pessoa (para o plano de guarda), na transação da anonimização. F3-FIX7a: os títulos vêm do razão
   * (`financeOf`); a leitura antiga de títulos (`receivablesOf`, workspace_records) saiu.
   */
  salesOf(tx: Tx, scope: SubjectScope, partyId: string): Promise<SaleSnapshot[]>;
  /** F2-FIX11: contratos recorrentes da pessoa (vivos e removidos), na transação da anonimização. */
  contractsOf(tx: Tx, scope: SubjectScope, partyId: string): Promise<ContractSnapshot[]>;
  /**
   * F3-H1: o financeiro novo da pessoa (títulos, pendências, extrato e Pix Automático), na transação da
   * anonimização, ANTES de qualquer gravação (o nome e o documento ainda estão no cadastro).
   */
  financeOf(tx: Tx, scope: SubjectScope, partyId: string): Promise<FinanceSnapshot>;
  /** F4-H5: as notas fiscais da pessoa (destinatária), na transação da anonimização. */
  fiscalOf(tx: Tx, scope: SubjectScope, partyId: string): Promise<FiscalSnapshot>;
  anonymize(tx: Tx, scope: SubjectScope, apply: AnonymizationApply): Promise<AnonymizationOutcome>;
  /** R-SEG-19: processos abertos da pessoa: os dela, os dos documentos dela e os de `records` (o que o plano manda guardar). */
  openLegalHolds(tx: Tx, scope: SubjectScope, partyId: string, records?: ReadonlyArray<{ source: string; sourceId: string }>): Promise<LegalHold[]>;
  /** Todos os processos registrados para a pessoa, os abertos primeiro. */
  listLegalHolds(scope: SubjectScope, partyId: string): Promise<LegalHold[]>;
  /** `previousPhones`: números que a pessoa usou antes e já não estão no cadastro; ficam guardados no processo. */
  insertLegalHold(tx: Tx, scope: SubjectScope, input: { partyId: string; reason: LegalHoldReason; reference: string | null; previousPhones?: readonly string[]; actorId: string }): Promise<LegalHold>;
  /** `lock` = FOR UPDATE (dentro de transação). */
  getLegalHold(tx: Tx | undefined, scope: SubjectScope, id: string, lock?: boolean): Promise<LegalHold | null>;
  releaseLegalHold(tx: Tx, scope: SubjectScope, id: string, actorId: string): Promise<LegalHold>;
  suspensionOf(tx: Tx, scope: SubjectScope, requestId: string): Promise<EraseSuspension | null>;
  /** O pedido passa a esperar (ou continua esperando, com os processos de agora). */
  suspendErase(tx: Tx, scope: SubjectScope, input: { requestId: string; partyId: string; reasons: LegalHoldReason[]; holdIds: string[]; actorId: string }): Promise<void>;
  resumeSuspended(tx: Tx, scope: SubjectScope, requestId: string): Promise<void>;
  decideSuspension(tx: Tx, scope: SubjectScope, input: { requestId: string; reason: string; holdIds: string[]; actorId: string }): Promise<void>;
  /** Pedidos abertos que esperam um processo (só da pessoa, quando informada). */
  suspendedRequests(scope: SubjectScope, partyId?: string): Promise<Array<{ requestId: string; partyId: string }>>;
}

/**
 * Junção F5 onda 1: anonimização de OUTRO módulo ligada ao titular (por exemplo, o aceite da ordem de serviço da F5-E1),
 * chamada pelo pedido do titular DENTRO da mesma transação, depois do cadastro e antes de concluir o pedido. Falha desfaz
 * tudo. Grava a própria trilha por `audit` (na mesma transação). Devolve quantos registros anonimizou.
 */
export type LinkedPartyAnonymizer<Tx = unknown> = (tx: Tx, input: {
  scope: SubjectScope;
  partyId: string;
  actorId: string;
  requestId: string;
  audit: (event: AuditEvent) => Promise<void>;
}) => Promise<{
  resource: string;
  anonymized: number;
  /** SEG-13: registros que podem ser da pessoa, mas ficaram como estão por não dar para ter certeza. */
  doubtful?: number;
  /** SEG-13: a memória da Sofia estava desligada e não pôde ser conferida. */
  memoryUnchecked?: boolean;
  /** SEG-13: o cadastro não tinha telefone; as conversas só foram procuradas pela ligação com o cadastro. */
  noPhone?: boolean;
  /** SEG-13: o cadastro não tinha e-mail; o chat do site em que só ele foi informado não foi procurado. */
  noEmail?: boolean;
  /** SEG-13: tarefa que ainda vai apagar o que fica fora do banco; não sai na resposta. */
  pendingErase?: string;
}>;

/** Na resposta ao titular, sempre que a memória não pôde ser conferida. */
export const SOFIA_MEMORY_UNCHECKED_TEXT = 'A memória da Sofia está desligada neste servidor e não pôde ser conferida.';

/** SEG-13: o que o pedido espera antes de fechar. */
export interface PendingErases<Tx = unknown> {
  /** Guarda o texto e a base legal com que o pedido fecha quando a tarefa acabar (na transação do pedido). */
  hold(tx: Tx, scope: SubjectScope, jobId: string, close: { response: string; legalBasis: string }): Promise<void>;
  /** Tenta agora o que falta do pedido. Não lança: o que falhar continua pendente. */
  resume(scope: SubjectScope, requestId: string): Promise<void>;
}

/* ------------------------------------------------------------------------------------------------
 * Erros
 * ---------------------------------------------------------------------------------------------- */

export type PrivacySubjectErrorCode =
  | 'PRIVACY_REQUEST_NOT_FOUND'
  | 'PRIVACY_REQUEST_CLOSED'
  | 'PRIVACY_REQUEST_TYPE_MISMATCH'
  | 'PRIVACY_REQUEST_PARTY_MISMATCH'
  | 'PRIVACY_REQUEST_IDEMPOTENCY_KEY_REUSED'
  | 'PRIVACY_CONFIRMATION_REQUIRED'
  | 'PRIVACY_PROTOCOL_EXHAUSTED'
  | 'PARTY_NOT_FOUND'
  | 'PARTY_HAS_OPEN_RECEIVABLES'
  | 'PARTY_HAS_ACTIVE_CONTRACTS'
  | 'PARTY_HAS_OPEN_FINANCE'
  | 'PARTY_HAS_PENDING_FISCAL'
  | 'PRIVACY_ERASE_PENDING'
  | 'PRIVACY_DOUBTS_PENDING'
  | 'PRIVACY_DOUBT_NOT_FOUND'
  | 'PRIVACY_DOUBT_DECIDED'
  | 'PRIVACY_DOUBT_PHONE_REQUIRED'
  | 'PRIVACY_LEGAL_HOLD'
  | 'PRIVACY_LEGAL_HOLD_NOT_FOUND'
  | 'PRIVACY_LEGAL_HOLD_RELEASED'
  | 'PRIVACY_LEGAL_HOLDS_CHANGED'
  | 'PRIVACY_REQUEST_NOT_SUSPENDED'
  | 'PARTY_ALREADY_ANONYMIZED';

/** `{ code, message }` (+ `details`) com status HTTP; o tratador de erros da API devolve como veio. */
export class PrivacySubjectError extends Error {
  readonly expose = true;

  constructor(
    readonly statusCode: number,
    readonly code: PrivacySubjectErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'PrivacySubjectError';
  }
}

export const privacyErrors = {
  requestNotFound: () => new PrivacySubjectError(404, 'PRIVACY_REQUEST_NOT_FOUND', 'Pedido do titular não encontrado. Confira o protocolo ou volte para a fila de pedidos.'),
  requestClosed: () => new PrivacySubjectError(409, 'PRIVACY_REQUEST_CLOSED', 'Este pedido já foi concluído ou recusado. Registre um pedido novo, se for o caso.'),
  typeMismatch: () => new PrivacySubjectError(422, 'PRIVACY_REQUEST_TYPE_MISMATCH', 'Só um pedido de anonimização ou de eliminação autoriza anonimizar o cadastro. Registre o pedido certo antes.'),
  partyMismatch: () => new PrivacySubjectError(422, 'PRIVACY_REQUEST_PARTY_MISMATCH', 'Este pedido é de outra pessoa. Abra o pedido a partir do cadastro certo.'),
  idempotencyReused: () => new PrivacySubjectError(409, 'PRIVACY_REQUEST_IDEMPOTENCY_KEY_REUSED', 'A chave de envio já foi usada em outro pedido. Gere uma chave nova e tente de novo.'),
  confirmationRequired: () => new PrivacySubjectError(400, 'PRIVACY_CONFIRMATION_REQUIRED', 'Confirme a anonimização (confirm: true). Ela não pode ser desfeita.'),
  protocolExhausted: () => new PrivacySubjectError(409, 'PRIVACY_PROTOCOL_EXHAUSTED', 'A numeração de protocolos do ano acabou. Fale com o suporte.'),
  partyNotFound: () => new PrivacySubjectError(404, 'PARTY_NOT_FOUND', 'Cadastro não encontrado. Confira o endereço ou volte para a lista.'),
  openReceivables: (count: number) => new PrivacySubjectError(409, 'PARTY_HAS_OPEN_RECEIVABLES', 'Há valores em aberto. Quite ou cancele antes de anonimizar.', { openReceivables: count }),
  /** F2-FIX12: contrato recorrente ativo ou suspenso ainda cobra a pessoa (o gerador D4 não pode cobrar anonimizado). */
  activeContracts: (numbers: number[]) => new PrivacySubjectError(409, 'PARTY_HAS_ACTIVE_CONTRACTS', 'Há contratos recorrentes ativos deste cliente. Encerre os contratos antes de anonimizar.', { contracts: numbers }),
  alreadyAnonymized: () => new PrivacySubjectError(409, 'PARTY_ALREADY_ANONYMIZED', 'Este cadastro já foi anonimizado.'),
  /** F3-H1: título aberto a receber ou a pagar, cobrança ativa, Pix Automático vivo ou pagamento sem título. */
  openFinance: (summary: OpenFinanceSummary) => new PrivacySubjectError(409, 'PARTY_HAS_OPEN_FINANCE', openFinanceMessage(summary), { ...summary }),
  /** SEG-13: fechar à mão diria ao titular que acabou. */
  erasePending: () => new PrivacySubjectError(409, 'PRIVACY_ERASE_PENDING', 'Este pedido ainda está incompleto: falta apagar a memória da Sofia ou um arquivo. O sistema tenta de novo sozinho e conclui o pedido quando terminar.'),
  /** SEG-13: quem trata o pedido ainda tem o que decidir. */
  doubtsPending: (count: number) => new PrivacySubjectError(409, 'PRIVACY_DOUBTS_PENDING', `Falta decidir ${count} item(ns) em dúvida deste pedido. Abra o pedido e diga, em cada um, se é desta pessoa.`, { pendingDoubts: count }),
  doubtNotFound: () => new PrivacySubjectError(404, 'PRIVACY_DOUBT_NOT_FOUND', 'Este item não está na lista do pedido. Atualize a página e confira.'),
  doubtDecided: () => new PrivacySubjectError(409, 'PRIVACY_DOUBT_DECIDED', 'Outra pessoa já decidiu este item de outro jeito. Atualize a página e confira.'),
  doubtPhoneRequired: () => new PrivacySubjectError(422, 'PRIVACY_DOUBT_PHONE_REQUIRED', 'Informe o telefone certo, com DDD, para procurar as conversas dele. Se for de outro país, comece com + e o código do país.'),
  /** R-SEG-19: a conversa alcança alguém com processo aberto. */
  doubtHeld: () => new PrivacySubjectError(409, 'PRIVACY_LEGAL_HOLD', 'Há processo aberto ligado a esta conversa, então nada foi apagado. Encerre o processo no cadastro da pessoa e decida de novo; o item continua na lista.'),
  /** R-SEG-19: concluir à mão diria ao titular que o apagamento foi feito. */
  legalHold: () => new PrivacySubjectError(409, 'PRIVACY_LEGAL_HOLD', 'Este pedido está aguardando: há processo aberto ligado a esta pessoa. Encerre o processo no cadastro dela ou registre a decisão de seguir.'),
  legalHoldNotFound: () => new PrivacySubjectError(404, 'PRIVACY_LEGAL_HOLD_NOT_FOUND', 'Processo não encontrado. Atualize a página e confira a lista.'),
  legalHoldReleased: () => new PrivacySubjectError(409, 'PRIVACY_LEGAL_HOLD_RELEASED', 'Este processo já foi encerrado. Se ele voltou a correr, registre de novo.'),
  /** A decisão vale para o que a pessoa viu na tela: a lista de agora vai junto para ela conferir. */
  legalHoldsChanged: (holds: HoldSummary[]) => new PrivacySubjectError(409, 'PRIVACY_LEGAL_HOLDS_CHANGED', 'A lista de processos deste pedido mudou. Confira a lista nova e decida de novo.', { holds }),
  notSuspended: () => new PrivacySubjectError(409, 'PRIVACY_REQUEST_NOT_SUSPENDED', 'Este pedido não está aguardando nenhum processo. Atualize a página.'),
  /** F4-H5: nota da pessoa ainda em trânsito (o corpo cifrado pode ser preciso para o reenvio com a mesma referência). */
  pendingFiscal: (count: number) => new PrivacySubjectError(409, 'PARTY_HAS_PENDING_FISCAL',
    `Há ${count} nota(s) fiscal(is) desta pessoa ainda em trânsito na autoridade. Espere a resposta da autoridade (ou resolva a nota em Notas fiscais) antes de anonimizar.`,
    { pendingDocuments: count }),
} as const;

/** "Há pendências no financeiro desta pessoa: …. <o que fazer> antes de anonimizar." Sem dado pessoal. */
export function openFinanceMessage(summary: OpenFinanceSummary): string {
  const found: string[] = [];
  const todo: string[] = [];
  if (summary.openReceivables > 0) found.push(`${summary.openReceivables} parcela(s) a receber em aberto`);
  if (summary.openPayables > 0) found.push(`${summary.openPayables} parcela(s) a pagar em aberto`);
  if (summary.openReceivables > 0 || summary.openPayables > 0) todo.push('Quite, cancele ou renegocie os títulos');
  if (summary.activeCharges > 0) {
    found.push(`${summary.activeCharges} cobrança(s) ativa(s)`);
    todo.push('cancele as cobranças');
  }
  if (summary.activePixMandates > 0) {
    found.push(`${summary.activePixMandates} Pix Automático ativo ou aguardando autorização`);
    todo.push('cancele o Pix Automático');
  }
  if (summary.pendingUnappliedPayments > 0) {
    found.push(`${summary.pendingUnappliedPayments} pagamento(s) sem título pendente(s)`);
    todo.push('resolva os pagamentos sem título');
  }
  const action = todo.length <= 1 ? todo.join('') : `${todo.slice(0, -1).join(', ')} e ${todo[todo.length - 1]}`;
  const sentence = action.charAt(0).toUpperCase() + action.slice(1);
  return `Há pendências no financeiro desta pessoa: ${found.join(', ')}. ${sentence} antes de anonimizar.`;
}
