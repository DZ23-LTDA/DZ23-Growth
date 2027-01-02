/**
 * F2-D1: contratos recorrentes (domínio `recurring-contracts`): contrato, itens, cobranças por
 * competência e reajustes. Tabelas da migração 20261202000800_f2_contratos_recorrentes.sql.
 *
 * Dinheiro em centavos inteiros (`Cents`), percentuais em pontos-base (`Bp`), quantidade em texto
 * decimal (até 4 casas), datas `AAAA-MM-DD`, competência `AAAA-MM`. No banco: `numeric(14,2)`,
 * `numeric(14,4)`, `date` e `text`.
 *
 * Quem decide transição de estado, ativação, prévia e geração é a API (D3) e o gerador (D4); aqui
 * só a forma e o armazenamento.
 */
import { PAYMENT_METHODS } from '../../../shared/src/sales.js';

import type { PriceTaxMode } from '../../../shared/src/price-tax.js';
import type { BillingFrequency, ContractAdjustment, ContractEnd } from '../../../shared/src/recurrence.js';
import type { PaymentMethod } from '../../../shared/src/sales.js';

export { BILLING_FREQUENCIES } from '../../../shared/src/recurrence.js';
export type { BillingFrequency, ContractAdjustment, ContractEnd } from '../../../shared/src/recurrence.js';

/** Quem age nas gravações do gerador (trilha: `actorKind: system`). */
export const RECURRING_BILLING_ACTOR = 'system:contratos';

export const CONTRACT_STATUSES = ['rascunho', 'ativo', 'suspenso', 'encerrado'] as const;
export type ContractStatus = (typeof CONTRACT_STATUSES)[number];

export const CONTRACT_END_MODES = ['sem_fim', 'ate_data', 'n_vezes'] as const;
export const ADJUSTMENT_MODES = ['indice', 'percentual_fixo'] as const;
export const ADJUSTMENT_INDEXES = ['ipca', 'igpm', 'inpc'] as const;
export type AdjustmentMode = (typeof ADJUSTMENT_MODES)[number];
export type AdjustmentIndex = (typeof ADJUSTMENT_INDEXES)[number];

/**
 * F2-D3: a forma de pagamento do contrato É o `PaymentMethod` de vendas (C2, backend/shared/src/sales.ts),
 * não uma lista própria: a cobrança gerada (D4) vira venda com a mesma forma. Os nomes ficam como
 * apelidos para quem já os usava (CHECK da 000800 conferido no teste estático contra esta lista).
 */
export const CONTRACT_PAYMENT_METHODS = PAYMENT_METHODS;
export type ContractPaymentMethod = PaymentMethod;

/**
 * F2-D3: transições de estado permitidas (de → para). Ativar, suspender, retomar e encerrar (ativo
 * ou suspenso); encerrado é final e nada volta a rascunho. A MESMA tabela está no banco
 * (`dz23_private.sales_contract_transition_allowed`, migração 20261202001450, gatilho
 * `trg_sales_contracts_guard`); o teste estático confere que são iguais.
 */
export const CONTRACT_TRANSITIONS = [
  ['rascunho', 'ativo'],
  ['ativo', 'suspenso'],
  ['suspenso', 'ativo'],
  ['ativo', 'encerrado'],
  ['suspenso', 'encerrado'],
] as const satisfies ReadonlyArray<readonly [ContractStatus, ContractStatus]>;

export const CONTRACT_DISCOUNT_TYPES = ['valor', 'percentual'] as const;
export type ContractDiscountType = (typeof CONTRACT_DISCOUNT_TYPES)[number];

export const CONTRACT_BILLING_STATUSES = ['gerada', 'cancelada'] as const;
export type ContractBillingStatus = (typeof CONTRACT_BILLING_STATUSES)[number];

export const CONTRACT_ADJUSTMENT_STATUSES = ['proposto', 'aplicado', 'recusado', 'adiado'] as const;
export type ContractAdjustmentStatus = (typeof CONTRACT_ADJUSTMENT_STATUSES)[number];

export const MAX_CONTRACT_ITEMS = 500;
export const MAX_GENERATE_DAYS_BEFORE = 60;
/**
 * F3-FIX15: com mandato Pix Automático ATIVO, o título da competência sai com pelo menos esta antecedência do
 * vencimento (a borda de cima da janela do job `pix-automatico-agendamento`, vencimento entre hoje + 2 e hoje +
 * 10; o teste f3-fix15 confere que é igual a `PIX_AUTOMATICO_WINDOW_MAX_DAYS`).
 */
export const PIX_AUTOMATICO_MANDATE_LEAD_DAYS = 10;
export const MAX_CONTRACT_NUMBER = 2_147_483_647;
/** `terms` (seções e versões do contrato antigo) até 1 MiB em JSON. */
export const MAX_TERMS_BYTES = 1_048_576;

export interface RecurringContractItem {
  id: string;
  itemId: string;
  variantId?: string;
  description: string;
  /** Texto decimal com ponto, até 4 casas, maior que zero ("2.5"). */
  quantity: string;
  unitPriceCents: number;
  /** Desconto da linha em centavos (0 quando não há). */
  discountCents: number;
  /**
   * Preço de origem: o de tabela quando a linha entrou, ou o último que quem aprova descontos aceitou. É contra ele que o limite de desconto
   * mede a soma de todas as mudanças. Só o servidor grava; ausente em linha antiga (vale o preço que ela tinha).
   */
  originUnitCents?: number;
}

export type ContractItemInput = Omit<RecurringContractItem, 'id' | 'discountCents'> & { id?: string; discountCents?: number };

/** `valor`: centavos; `percentual`: pontos-base (0 a 10 000). */
export interface ContractDiscount { type: ContractDiscountType; value: number }

export interface ContractBillingSettings {
  frequency: BillingFrequency;
  /** Obrigatório para ativar (o banco recusa contrato fora do rascunho sem ele). */
  dayOfMonth?: number;
  startDate: string;
  end: ContractEnd;
  paymentMethod: ContractPaymentMethod;
  /** Dias de antecedência para gerar a cobrança (0 a 60). */
  generateDaysBefore: number;
  installmentsPerBilling: 1;
}

export interface RecurringContract {
  id: string;
  number: number;
  partyId: string;
  salespersonId?: string;
  status: ContractStatus;
  items: RecurringContractItem[];
  discount: ContractDiscount;
  billing: ContractBillingSettings;
  adjustment: ContractAdjustment;
  /** R27: preço combinado sem imposto (CBS, IBS e o que mais for por fora somam na cobrança). Ausente = já está no preço. */
  priceTaxMode?: PriceTaxMode;
  financeCategoryId?: string;
  costCenterId?: string;
  bankAccountId?: string;
  /** Seções e versões do contrato antigo (workspace_records `contracts`), copiadas pela E3. */
  terms?: unknown;
  notes?: string;
  billingsGenerated: number;
  nextBillingDate?: string;
  activatedAt?: string;
  suspendedAt?: string;
  endedOn?: string;
  ownerId: string;
  legacySource?: string;
  createdAt: string;
  updatedAt: string;
  /** FIX-REV-D: versão da linha (`updated_at` em microssegundos; `updatedAt` só tem milissegundos). Só se compara por igualdade. */
  version: string;
  createdBy: string;
  updatedBy: string;
}

export type RecurringContractSummary = Omit<RecurringContract, 'items' | 'terms'> & { itemCount: number };

type Nullable<T> = { [K in keyof T]?: T[K] | null };

type ContractOptional = 'priceTaxMode' | 'salespersonId' | 'financeCategoryId' | 'costCenterId' | 'bankAccountId' | 'terms' | 'notes'
  | 'nextBillingDate' | 'activatedAt' | 'suspendedAt' | 'endedOn' | 'legacySource';

export type ContractInput = Pick<RecurringContract, 'number' | 'partyId' | 'billing' | 'ownerId'>
  & Partial<Pick<RecurringContract, ContractOptional | 'status' | 'billingsGenerated' | 'adjustment' | 'discount'>>
  & { id?: string; items?: ContractItemInput[] };

/** `items` troca todos os itens; opcionais aceitam `null` (= limpar). Número e id não mudam. */
export type ContractPatch = Partial<Pick<RecurringContract, 'partyId' | 'status' | 'billing' | 'adjustment' | 'discount' | 'billingsGenerated' | 'ownerId'>>
  & Nullable<Pick<RecurringContract, ContractOptional>>
  & { items?: ContractItemInput[] };

export interface ContractBilling {
  id: string;
  contractId: string;
  competence: string;
  dueDate: string;
  amountCents: number;
  salesDocumentId?: string;
  status: ContractBillingStatus;
  createdAt: string;
  updatedAt: string;
}

export type ContractBillingInput = Pick<ContractBilling, 'contractId' | 'competence' | 'dueDate' | 'amountCents'>
  & Partial<Pick<ContractBilling, 'salesDocumentId' | 'status'>> & { id?: string };
export type ContractBillingPatch = { status?: ContractBillingStatus; salesDocumentId?: string | null };

export interface ContractAdjustmentRecord {
  id: string;
  contractId: string;
  competence: string;
  mode: AdjustmentMode;
  /** Só no modo `indice`. */
  index?: AdjustmentIndex;
  /** Acumulado com 6 casas ("4.832100"); ausente quando adiado sem índice. */
  accumulatedPercent?: string;
  beforeCents: number;
  afterCents?: number;
  status: ContractAdjustmentStatus;
  notifiedAt?: string;
  decidedBy?: string;
  decidedAt?: string;
  note?: string;
  createdAt: string;
  updatedAt: string;
  /** FIX-REV-D: versão da linha do reajuste (editar o percentual não muda a versão do contrato). */
  version: string;
}

export type ContractAdjustmentInput = Pick<ContractAdjustmentRecord, 'contractId' | 'competence' | 'mode' | 'beforeCents'>
  & Partial<Pick<ContractAdjustmentRecord, 'index' | 'accumulatedPercent' | 'afterCents' | 'status' | 'notifiedAt' | 'decidedBy' | 'decidedAt' | 'note'>>
  & { id?: string };
export type ContractAdjustmentPatch = { status?: ContractAdjustmentStatus }
  & Nullable<Pick<ContractAdjustmentRecord, 'accumulatedPercent' | 'afterCents' | 'notifiedAt' | 'decidedBy' | 'decidedAt' | 'note'>>;

export type ContractErrorCode =
  | 'CONTRACT_INVALID'
  | 'CONTRACT_NOT_FOUND'
  | 'CONTRACT_ID_DUPLICATE'
  | 'CONTRACT_NUMBER_DUPLICATE'
  | 'CONTRACT_PARTY_NOT_FOUND'
  | 'CONTRACT_SALESPERSON_NOT_FOUND'
  | 'CONTRACT_ITEM_INVALID'
  | 'CONTRACT_ITEM_NOT_FOUND'
  | 'CONTRACT_TOO_MANY_ITEMS'
  | 'CONTRACT_BILLING_INVALID'
  | 'CONTRACT_BILLING_NOT_FOUND'
  | 'CONTRACT_ADJUSTMENT_INVALID'
  | 'CONTRACT_ADJUSTMENT_NOT_FOUND'
  | 'CONTRACT_TRANSITION_INVALID'
  | 'CONTRACT_FINANCE_REF_NOT_FOUND'
  | 'SALE_LOCKED_BY_FISCAL_DOCUMENT';

const messages: Record<ContractErrorCode, string> = {
  CONTRACT_INVALID: 'Contrato inválido: confira a pessoa, a data de início, o dia de vencimento (1 a 31), o fim (data depois do início ou de 1 a 1.000 cobranças), o desconto e o reajuste (mês de 1 a 12).',
  CONTRACT_NOT_FOUND: 'Contrato não encontrado. Atualize a lista e tente de novo.',
  CONTRACT_ID_DUPLICATE: 'Já existe um contrato com esse identificador. Gere outro.',
  CONTRACT_NUMBER_DUPLICATE: 'Já existe um contrato com esse número nesta empresa. Use o próximo número da sequência.',
  CONTRACT_PARTY_NOT_FOUND: 'A pessoa do contrato não existe nesta empresa. Escolha um cliente cadastrado.',
  CONTRACT_SALESPERSON_NOT_FOUND: 'O vendedor não existe nesta empresa. Escolha um vendedor da lista.',
  CONTRACT_ITEM_INVALID: 'Item do contrato inválido: escolha um item do catálogo, dê uma descrição e use quantidade maior que zero (até 4 casas) e valores em centavos sem negativo.',
  CONTRACT_ITEM_NOT_FOUND: 'Um item (ou variação) do contrato não existe no catálogo desta empresa. Escolha outro item.',
  CONTRACT_TOO_MANY_ITEMS: 'O contrato aceita até 500 itens. Agrupe itens parecidos.',
  CONTRACT_BILLING_INVALID: 'Cobrança inválida: use competência AAAA-MM, vencimento AAAA-MM-DD e valor em centavos sem negativo.',
  CONTRACT_BILLING_NOT_FOUND: 'Cobrança do contrato não encontrada. Atualize a tela e tente de novo.',
  CONTRACT_ADJUSTMENT_INVALID: 'Reajuste inválido: índice só no modo por índice, acumulado acima de −100 % com até 6 casas, e valor reajustado quando o reajuste é proposto ou aplicado.',
  CONTRACT_ADJUSTMENT_NOT_FOUND: 'Reajuste não encontrado. Atualize a tela e tente de novo.',
  CONTRACT_TRANSITION_INVALID: 'Essa mudança de situação não é permitida: rascunho só ativa, ativo suspende ou encerra, suspenso retoma ou encerra, e encerrado é final. Atualize a tela e confira a situação do contrato.',
  // F3-C5: categoria, centro de custo e conta do contrato ligados por FK composta aos cadastros do razão.
  CONTRACT_FINANCE_REF_NOT_FOUND: 'A categoria financeira, o centro de custo ou a conta bancária do contrato não existe no Financeiro desta empresa. Escolha um cadastro da lista (Financeiro > Configurações) e tente de novo.',
  // F4-FIX-DS-D (item 10): o mesmo código da trava da venda (gatilho do banco 20261210001240).
  SALE_LOCKED_BY_FISCAL_DOCUMENT: 'Esta cobrança do contrato tem nota fiscal em andamento ou autorizada. Para cancelar a cobrança, cancele a nota antes (Notas fiscais › a nota › Cancelar).',
};

/** Erro de domínio `{ code, message }` com próxima ação, para a API (D3) responder 404/409/422. */
export class ContractError extends Error {
  constructor(readonly code: ContractErrorCode) {
    super(messages[code]);
    this.name = 'ContractError';
  }
}
