import { createCrudStore, uid } from "@/lib/createCrudStore";
import { runtime } from "@/config/runtime";

export interface KnowledgeArticle {
  id: string;
  createdAt: string;
  title: string;
  category: string;
  tags: string[];
  /** Módulos DZ23 relacionados (ex: "whatsapp", "crm", "finance"). */
  modules?: string[];
  content: string;
  status: "Rascunho" | "Publicado" | "Arquivado";
  trainedAt?: string;
  memoryDocumentId?: string;
}

const devSeed: KnowledgeArticle[] = [
  {
    id: uid(),
    createdAt: new Date().toISOString(),
    title: "Como funciona a Sofia",
    category: "Geral",
    tags: ["sofia"],
    modules: ["ai"],
    content: "A Sofia é a camada de sugestões locais do DZ23. Usa dados reais do CRM, Inbox, tarefas e financeiro para propor próximas ações.",
    status: "Publicado",
  },
];

const seed: KnowledgeArticle[] = runtime.LOAD_DEV_FIXTURES ? devSeed : [];

export const useKnowledgeBaseStore = createCrudStore<KnowledgeArticle>("knowledgeBase", seed);
