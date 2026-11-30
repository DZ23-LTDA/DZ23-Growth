import { createCrudStore, uid } from "@/lib/createCrudStore";
import { runtime } from "@/config/runtime";

export type FinancialDocumentType =
  | "recibo"
  | "nota-promissoria"
  | "confissao-divida"
  | "termo-quitacao"
  | "contrato-parcelamento";

export interface InstallmentPlanRow {
  index: number;
  dueDate: string;
  value: number;
}

export interface FinancialDocument {
  id: string;
  createdAt: string;
  type: FinancialDocumentType;
  number: string;
  creditor: string;
  debtor: string;
  debtorDoc?: string;
  debtorAddress?: string;
  amount: number;
  amountInWords?: string;
  issueDate: string;
  dueDate?: string;
  city?: string;
  uf?: string;
  notes?: string;
  witness1?: string;
  witness1Doc?: string;
  witness2?: string;
  witness2Doc?: string;
  // recibo
  payer?: string;
  receiver?: string;
  paymentMethod?: string;
  paymentDate?: string;
  reference?: string;
  // nota promissoria
  payee?: string;
  paymentPlace?: string;
  lateInterest?: number;
  latePenalty?: number;
  // confissao / parcelamento
  installments?: number;
  installmentValue?: number;
  monthlyInterest?: number;
  correction?: string;
  guarantees?: string;
  clauses?: string;
  // parcelamento
  totalValue?: number;
  downPayment?: number;
  periodicity?: "mensal" | "quinzenal" | "semanal";
  firstInstallmentDate?: string;
  discount?: number;
  schedule?: InstallmentPlanRow[];
  // quitacao
  originalDocumentId?: string;
  settledAmount?: number;
  settlementDate?: string;
}

const devSeed: FinancialDocument[] = [
  {
    id: uid(),
    createdAt: new Date().toISOString(),
    type: "recibo",
    number: "REC-0001",
    creditor: "DZ23 Demo Ltda",
    debtor: "João da Silva",
    debtorDoc: "123.456.789-00",
    amount: 1500,
    issueDate: new Date().toISOString().slice(0, 10),
    payer: "João da Silva",
    receiver: "DZ23 Demo Ltda",
    paymentMethod: "PIX",
    paymentDate: new Date().toISOString().slice(0, 10),
    reference: "Pagamento de serviços de consultoria",
  },
];

const seed: FinancialDocument[] = runtime.LOAD_DEV_FIXTURES ? devSeed : [];

export const useFinancialDocumentsStore = createCrudStore<FinancialDocument>("financial-documents", seed);

export const DOC_TYPE_LABEL: Record<FinancialDocumentType, string> = {
  recibo: "Recibo",
  "nota-promissoria": "Nota Promissória",
  "confissao-divida": "Confissão de Dívida",
  "termo-quitacao": "Termo de Quitação",
  "contrato-parcelamento": "Contrato de Parcelamento",
};
