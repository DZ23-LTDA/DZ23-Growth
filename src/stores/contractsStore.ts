import { createCrudStore, uid } from "@/lib/createCrudStore";
import { runtime } from "@/config/runtime";

export type ContractStatus =
  | "Rascunho"
  | "Enviado"
  | "Assinado"
  | "Recusado"
  | "Cancelado"
  | "Vencido";

export interface ContractSection {
  id: string;
  title: string;
  body: string;
}

export type ContractEventType =
  | "created"
  | "updated"
  | "sent"
  | "signed"
  | "declined"
  | "cancelled"
  | "expired"
  | "invoiced"
  | "task"
  | "version";

export interface ContractEvent {
  id: string;
  at: string;
  type: ContractEventType;
  message: string;
}

export interface ContractVersion {
  id: string;
  at: string;
  label: string;
  sections: ContractSection[];
}

export interface Contract {
  id: string;
  createdAt: string;
  title: string;
  clientName: string;
  value: number;
  startDate: string;
  endDate: string;
  status: ContractStatus;
  signedAt?: string;

  // Core links
  clientId?: string;
  companyId?: string;
  dealId?: string;
  invoiceId?: string;

  // Content
  sections?: ContractSection[];
  versions?: ContractVersion[];
  events?: ContractEvent[];
  envelopeId?: string;
  notes?: string;
}

const devSeed: Contract[] = [
  {
    id: uid(),
    createdAt: new Date().toISOString(),
    title: "Contrato anual de serviço",
    clientName: "Rafael Pires",
    value: 12000,
    startDate: "2026-01-01",
    endDate: "2026-12-31",
    status: "Assinado",
    signedAt: new Date().toISOString(),
    sections: [
      { id: uid(), title: "Objeto", body: "Prestação de serviços de consultoria." },
      { id: uid(), title: "Valor e pagamento", body: "R$ 12.000,00 pagos mensalmente." },
    ],
    events: [
      { id: uid(), at: new Date().toISOString(), type: "created", message: "Contrato criado" },
      { id: uid(), at: new Date().toISOString(), type: "signed", message: "Assinado pelo cliente" },
    ],
  },
];

const seed: Contract[] = runtime.LOAD_DEV_FIXTURES ? devSeed : [];

export const useContractsStore = createCrudStore<Contract>("contracts", seed);
