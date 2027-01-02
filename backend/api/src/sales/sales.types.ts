import type {
  SalesDiscount,
  SalesDocument,
  SalesDocumentEvent,
  SalesDocumentKind,
  SalesDocumentStatus,
  SalesInstallment,
  SalesItemInput,
  SalesOrigin,
  SalesSettings,
} from '../../../shared/src/sales.js';
import type { PriceTaxMode } from '../../../shared/src/price-tax.js';
import type { DatabaseTransaction } from '../database/index.js';

export type SalesScope = { tenantId: string; companyId: string };
export type Change<T> = { before: T; after: T };

/** Linha informada por quem grava: o repositório calcula total da linha e rateio. `id`: R27, a linha da composição do preço é a da venda. */
export type SalesDraftItem = SalesItemInput & { id?: string; description: string; costCents?: number };

/**
 * Documento a gravar. O número vem de quem chama (C4: `DocumentSequenceService.next` na mesma
 * transação). Totais, rateio e conferência das parcelas são calculados aqui (`computeTotals`),
 * nunca aceitos de fora. `status` padrão: o inicial do tipo (rascunho, aberto, confirmada).
 */
export interface SalesDocumentDraft {
  id?: string;
  kind: SalesDocumentKind;
  number: number;
  status?: SalesDocumentStatus;
  partyId: string;
  salespersonId?: string;
  priceListId?: string;
  issueDate: string;
  validUntil?: string;
  deliveryDate?: string;
  financeCategoryId?: string;
  costCenterId?: string;
  bankAccountId?: string;
  items: SalesDraftItem[];
  discount?: SalesDiscount;
  freightCents?: number;
  otherCostsCents?: number;
  /** R27: total menos o combinado, vindo da conta do preço (`sale-price.port.ts`). Nunca aceito de fora. */
  taxesOnTopCents?: number;
  priceTaxMode?: PriceTaxMode;
  installments?: SalesInstallment[];
  notes?: string;
  internalNotes?: string;
  fiscalNotes?: string;
  fiscalOperationNature?: string;
  /** F4-H1: regra de operação da C2 para a nota. */
  fiscalOperationRuleId?: string;
  origin?: SalesOrigin;
  sourceDocumentId?: string;
  /** F5-E4: OS faturada (só com origem `ordem_servico`, e só ela tem). Gravada na criação; nenhuma alteração muda. */
  serviceOrderId?: string;
  opportunityId?: string;
  contractId?: string;
  ownerId: string;
  approvedDiscountBy?: string;
  isDemo?: boolean;
  legacySource?: string;
}

type Nullable<T> = { [K in keyof T]?: T[K] | null };

/**
 * Alteração de documento. Campo ausente = mantém; `null` = limpa (opcionais). `items`, `discount`,
 * frete, outros e parcelas recalculam os totais. Documento travado só aceita o que `assertEditable`
 * deixa (venda confirmada: `notes`, `internalNotes`, `salespersonId`).
 */
export type SalesDocumentPatch =
  Partial<Pick<SalesDocumentDraft, 'partyId' | 'issueDate' | 'items' | 'freightCents' | 'otherCostsCents' | 'taxesOnTopCents' | 'installments' | 'ownerId'>>
  & Nullable<Pick<SalesDocumentDraft, 'salespersonId' | 'priceListId' | 'validUntil' | 'deliveryDate' | 'financeCategoryId'
    | 'costCenterId' | 'bankAccountId' | 'discount' | 'notes' | 'internalNotes' | 'fiscalNotes' | 'fiscalOperationNature' | 'fiscalOperationRuleId'
    | 'opportunityId' | 'contractId' | 'approvedDiscountBy'>>;

export type SalesDocumentSummary = Omit<SalesDocument, 'items' | 'installments'> & { itemCount: number };

export interface SalesListQuery {
  kind?: SalesDocumentKind;
  /** F2-F2: só documentos desta origem (ex.: `pdv`, os orçamentos do caixa). */
  origin?: SalesOrigin;
  status?: SalesDocumentStatus | readonly SalesDocumentStatus[];
  partyId?: string;
  salespersonId?: string;
  /** "Só os seus": só documentos destes donos (lista vazia = nada). */
  ownerIds?: readonly string[];
  /** Só dígitos: número exato; senão, texto (tipo, número, cliente e observações, sem acento). */
  search?: string;
  issuedFrom?: string;
  issuedTo?: string;
  /** Padrão: inclui os de demonstração. */
  includeDemo?: boolean;
  page?: number;
  pageSize?: number;
}

export interface SalesListResult { items: SalesDocumentSummary[]; total: number }

export type SalesSettingsPatch = Partial<Omit<SalesSettings, 'quoteFooter'>> & { quoteFooter?: string | null };

/**
 * Contrato de armazenamento dos documentos de venda (F2-C2). Escritas rodam na transação de quem
 * chama (`Tx`, já no escopo da empresa, junto da auditoria); leituras abrem a própria transação de
 * escopo ou usam a `tx` informada. Documento apagado (`deleted_at`) some das leituras. Recusas são
 * `SalesError`.
 */
export interface SalesRepository<Tx = DatabaseTransaction> {
  create(tx: Tx, scope: SalesScope, draft: SalesDocumentDraft, actorId: string): Promise<SalesDocument>;
  get(scope: SalesScope, id: string, tx?: Tx): Promise<SalesDocument | null>;
  /** Os documentos pedidos que existem, pelo id, com o número de consultas de um só (listas que mostram itens). */
  getMany(scope: SalesScope, ids: readonly string[], tx?: Tx): Promise<Map<string, SalesDocument>>;
  /** Lê travando a linha (`FOR UPDATE`) até o fim da transação: conversão e mudança de estado. */
  lock(tx: Tx, scope: SalesScope, id: string): Promise<SalesDocument | null>;
  /** Documento ativo (não cancelado) gerado a partir de `sourceDocumentId` com o tipo informado. */
  findActiveBySource(scope: SalesScope, sourceDocumentId: string, kind: SalesDocumentKind, tx?: Tx): Promise<SalesDocument | null>;
  /** F5-E4: a venda viva (não cancelada) que faturou a OS; `null` se não há. */
  findActiveByServiceOrder?(scope: SalesScope, serviceOrderId: string, tx?: Tx): Promise<SalesDocument | null>;
  list(scope: SalesScope, query: SalesListQuery, tx?: Tx): Promise<SalesListResult>;
  update(tx: Tx, scope: SalesScope, id: string, patch: SalesDocumentPatch, actorId: string): Promise<Change<SalesDocument>>;
  transition(tx: Tx, scope: SalesScope, id: string, to: SalesDocumentStatus, actorId: string, reason?: string): Promise<Change<SalesDocument>>;
  listEvents(scope: SalesScope, id: string, tx?: Tx): Promise<SalesDocumentEvent[]>;
  getSettings(scope: SalesScope, tx?: Tx): Promise<SalesSettings>;
  saveSettings(tx: Tx, scope: SalesScope, patch: SalesSettingsPatch, actorId: string): Promise<Change<SalesSettings>>;
}
