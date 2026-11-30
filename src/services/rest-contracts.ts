/**
 * Per-domain Zod schemas used when running against the real REST backend
 * (VITE_API_MODE=api). Kept out of RestProvider so contract updates don't
 * require touching provider wiring.
 *
 * Missing entries are treated as "no server-side validation yet" — the
 * response is trusted as-is until a schema is registered.
 */

import { z } from "zod";
import type { DomainKey } from "@/services/queryKeys";
import {
  CompanySchema,
  MembershipSchema,
  UserSchema,
} from "@/lib/contracts";

// Slim, forward-compatible shapes for the six domains highlighted by Wave 6.
// Fields marked `.passthrough()` keep extra server fields around without
// tripping the parser during backend evolution.

const ContactContractSchema = z
  .object({
    id: z.string(),
    name: z.string().optional(),
    email: z.string().optional(),
    phone: z.string().optional(),
  })
  .passthrough();

const ProductContractSchema = z
  .object({
    id: z.string(),
    name: z.string().optional(),
    sku: z.string().optional(),
    price: z.number().optional(),
    stock: z.number().optional(),
    minStock: z.number().nonnegative().optional(),
    cost: z.number().nonnegative().optional(),
    supplier: z.string().optional(),
    active: z.boolean().optional(),
    retailKind: z.enum(["simple", "variant", "kit"]).optional(),
    parentProductId: z.string().nullable().optional(),
    variantLabel: z.string().nullable().optional(),
    kitItems: z.array(z.object({ productId: z.string(), quantity: z.number().positive() })).nullable().optional(),
    promotion: z.object({ label: z.string(), price: z.number().nonnegative(), startsAt: z.string(), endsAt: z.string(), status: z.enum(["ativa", "inativa"]) }).nullable().optional(),
  })
  .passthrough();

const DealContractSchema = z
  .object({
    id: z.string(),
    company: z.string().optional(),
    contact: z.string().optional(),
    value: z.number().optional(),
    stage: z.string().optional(),
    columnId: z.string().optional(),
  })
  .passthrough();

const FinanceContractSchema = z
  .object({
    id: z.string(),
    customer: z.string().optional(),
    description: z.string().optional(),
    amount: z.number().optional(),
    status: z.string().optional(),
    dueAt: z.string().optional(),
  })
  .passthrough();

const InventoryMovementContractSchema = z
  .object({
    id: z.string(),
    productId: z.string().optional(),
    businessUnitId: z.string().optional(),
    type: z.string().optional(),
    quantity: z.number().optional(),
    createdAt: z.string().optional(),
  })
  .passthrough();

const ContractContractSchema = z
  .object({
    id: z.string(),
    title: z.string().optional(),
    status: z.string().optional(),
  })
  .passthrough();

const DocumentContractSchema = z
  .object({
    id: z.string(),
    name: z.string().optional(),
    type: z.string().optional(),
  })
  .passthrough();

const NotificationContractSchema = z
  .object({
    id: z.string(),
    title: z.string().optional(),
    message: z.string().optional(),
    read: z.boolean().optional(),
    createdAt: z.string().optional(),
  })
  .passthrough();

/**
 * Recursos genéricos do workspace que o backend expõe em /api/{resource}.
 * Espelho exato de `workspaceRecordResources` no backend
 * (backend/api/src/workspace-records/workspace-records.types.ts), conferido por
 * `workspace-resources-mirror.test.ts`. Só o núcleo do ERP entra aqui.
 */
export const WORKSPACE_RESOURCES = [
  "contacts",
  "products",
  "tasks",
  "projects",
  "deals",
  "finance",
  "finance-categories",
  "finance-cost-centers",
  "inventory",
  "calendar",
  "whatsapp",
  "automations",
  "documents",
  "contracts",
  "agents",
  "knowledge",
  "purchases",
  "modules",
  "reports",
  "health-score-settings",
  "companies",
  "users",
  "financial-documents",
  "pos-suspended-sales",
  "pos-quotes",
  "pos-returns",
  "pos-commission-rules",
  "pos-commissions",
  "pos-operators",
  "pos-audit",
] as const;

export type WorkspaceResource = (typeof WORKSPACE_RESOURCES)[number];

export const REST_SCHEMAS: Partial<Record<DomainKey, z.ZodTypeAny>> = {
  users: UserSchema.passthrough(),
  companies: CompanySchema.passthrough(),
  contacts: ContactContractSchema,
  products: ProductContractSchema,
  crm: DealContractSchema,
  finance: FinanceContractSchema,
  inventory: InventoryMovementContractSchema,
  contracts: ContractContractSchema,
  documents: DocumentContractSchema,
  // memberships schema is exposed for services that need it directly
};

export { MembershipSchema };
