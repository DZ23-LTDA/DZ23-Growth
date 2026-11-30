import { createCrudStore, uid } from "@/lib/createCrudStore";
import { runtime } from "@/config/runtime";

export type PurchaseStatus = "Rascunho" | "Enviado" | "Recebido" | "Cancelado";

export interface PurchaseEvent {
  at: string;
  kind: "created" | "status" | "approved" | "received" | "finance" | "inventory" | "note";
  message: string;
}

export interface PurchaseOrder {
  id: string;
  createdAt: string;
  number: string;
  supplier: string;
  supplierId?: string;
  productName: string;
  productId?: string;
  quantity: number;
  unitCost: number;
  status: PurchaseStatus;
  receivedAt?: string;
  approvedAt?: string;
  invoiceId?: string;
  timeline?: PurchaseEvent[];
}

const devSeed: PurchaseOrder[] = [
  {
    id: uid(),
    createdAt: new Date().toISOString(),
    number: "PC-001",
    supplier: "Distribuidora ABC",
    productName: "Produto A",
    quantity: 50,
    unitCost: 12.5,
    status: "Enviado",
    timeline: [{ at: new Date().toISOString(), kind: "created", message: "Pedido criado" }],
  },
];

const seed: PurchaseOrder[] = runtime.LOAD_DEV_FIXTURES ? devSeed : [];

export const usePurchasesStore = createCrudStore<PurchaseOrder>("purchases", seed);
