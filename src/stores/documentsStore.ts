import { createCrudStore, uid } from "@/lib/createCrudStore";
import { runtime } from "@/config/runtime";

export interface SofiaDocument {
  id: string;
  createdAt: string;
  name: string;
  type: string;
  clientName?: string;
  tags: string[];
  validUntil?: string;
  status: "Ativo" | "Vencido" | "Arquivado";
  sizeKb: number;
}

const devSeed: SofiaDocument[] = [
  { id: uid(), createdAt: new Date().toISOString(), name: "Proposta Aurora.pdf", type: "PDF", clientName: "Marina Costa", tags: ["proposta"], status: "Ativo", sizeKb: 320 },
];

const seed: SofiaDocument[] = runtime.LOAD_DEV_FIXTURES ? devSeed : [];

export const useDocumentsStore = createCrudStore<SofiaDocument>("documents", seed);
