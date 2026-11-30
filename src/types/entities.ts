/**
 * Type-only barrel — re-exports domain entity types so pages can stay
 * decoupled from the `stores/*` implementation paths. Pages MUST import
 * entity types from here, not from `@/stores/...`.
 */

export type { Agent, AgentType } from "@/stores/agentsStore";
export type { Automation } from "@/stores/automationsStore";
export type { Contract, ContractStatus } from "@/stores/contractsStore";
export type { SofiaDocument } from "@/stores/documentsStore";
export type { KnowledgeArticle } from "@/stores/knowledgeBaseStore";
export type { PurchaseOrder, PurchaseStatus } from "@/stores/purchasesStore";
export type { Invoice, InvoiceStatus } from "@/stores/financeStore";
