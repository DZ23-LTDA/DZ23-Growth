/**
 * R27-B6 (C2): quanto o cliente paga pela venda. Vendas pergunta por esta porta e nunca soma imposto: quem calcula é
 * `fiscal/price-composition`, com o mesmo rascunho que a nota usa. Sem a porta, o total é o combinado, como sempre foi.
 */
import type { PriceTaxMode } from '../../../shared/src/price-tax.js';
import type { PublicBuyerCode, PublicBuyerRefusal } from '../../../shared/src/public-buyer.js';
import type { SalesDocument } from '../../../shared/src/sales.js';
import type { SalesScope } from './sales.types.js';

/** Por que a nota desta venda não vai sair pelo DZ23, e o que fazer. */
export interface SaleFiscalBlockReason {
  code: string;
  /** Modelo da nota; `null` = vale para a venda inteira. */
  model: string | null;
  message: string;
  nextStep: string;
}

export interface SaleFiscalBlock {
  /** Muda quando muda qualquer motivo: é o que a pessoa devolve para confirmar ciente. */
  readinessHash: string;
  reasons: SaleFiscalBlockReason[];
}

/** O que soma por cima do combinado. */
export interface SaleTaxesOnTop { cbsCents: number; ibsCents: number; otherOnTopCents: number }

export interface SalePrice {
  /** Total menos o combinado (na NFS-e com imposto dentro, até -3 centavos por item; no caixa, sempre zero). `null` = não deu para calcular. */
  taxesOnTopCents: number | null;
  taxes?: SaleTaxesOnTop;
  /** `null` = a nota pode sair. */
  block: SaleFiscalBlock | null;
  /** Venda que não pode ser feita nem com ciência (órgão público da Reforma em diante, regras de imposto de outra versão). Ausente = pode. */
  refusal?: Omit<SaleFiscalBlockReason, 'model'> & { code: PublicBuyerCode | 'FISCAL_RULES_OUTDATED' };
  /** A conta pronta para `record`. Ausente = nada a gravar. */
  prepared?: unknown;
}

/** A nota do modelo pode sair hoje? `null` = pode, ou a empresa não emite nota pelo DZ23. Só responde da Reforma em diante. */
export interface SaleReadinessPort {
  readiness(scope: SalesScope, model: 'nfce'): Promise<SaleFiscalBlock | null>;
  /** Dá para vender a este cliente? `null` = dá. `at` = quando a venda aconteceu (sem ele, agora). */
  buyerRefusal(scope: SalesScope, partyId: string, at?: Date): Promise<PublicBuyerRefusal | null>;
}

/** Venda que cobra a competência de um contrato: a data do fato é o 1º dia dela, e a conta fica no nome do ciclo (o mesmo da nota). */
export interface SaleContractCycle { contractId: string; billingId: string; competence: string }

export interface SalePricePort<Tx> {
  /** Lê cadastro e regras e calcula, FORA de transação. As linhas já vêm com o id que terão no banco. */
  price(scope: SalesScope, sale: SalesDocument, mode: PriceTaxMode, cycle?: SaleContractCycle): Promise<SalePrice>;
  /** Grava a conta na transação da venda confirmada; recusa se a venda gravada não é a que foi calculada. */
  record(tx: Tx, scope: SalesScope, sale: SalesDocument, price: SalePrice, actorId: string): Promise<void>;
}
