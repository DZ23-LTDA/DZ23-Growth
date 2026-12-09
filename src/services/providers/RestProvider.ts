/**
 * RestProvider — generic REST implementation of ICrudService per domain.
 *
 * Active when VITE_API_MODE=api. All calls go through `apiRequest` from
 * `@/lib/api`, so they inherit auth, tenant, retries, timeout, correlation-id
 * and typed ApiError handling from the Onda 4 HTTP layer.
 *
 * Endpoint convention (override per domain if needed):
 *   GET    /{resource}
 *   GET    /{resource}/{id}
 *   POST   /{resource}
 *   PATCH  /{resource}/{id}
 *   DELETE /{resource}/{id}
 *   GET    /{resource}?q=&page=&pageSize=
 *
 * Server-side pagination is expected to return:
 *   { items: T[], total: number, page: number, pageSize: number }
 * A plain array response is accepted for `list()` for legacy backends.
 *
 * `useAll()` is a thin useQuery wrapper — pages should prefer the entity
 * hooks in `@/services/hooks`.
 */

import { useQuery } from "@tanstack/react-query";
import type { ZodTypeAny } from "zod";
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";
import { useTenant } from "@/hooks/useTenant";
import { queryKeys, type DomainKey } from "@/services/queryKeys";
import { REST_SCHEMAS } from "@/services/rest-contracts";
import type {
  ICrudService,
  PaginatedResult,
  PaginationParams,
  SearchParams,
} from "@/services/types";
import type { Task, WhatsappInstance } from "@/types/sofia";
import type { Company } from "@/types/tenant";
import type { Appointment } from "@/stores/calendarStore";
import type { InventoryMovement } from "@/stores/inventoryStore";
import type { BusinessModule } from "@/stores/modulesStore";
import type { Automation } from "@/stores/automationsStore";
import type { SofiaDocument } from "@/stores/documentsStore";
import type { Agent } from "@/stores/agentsStore";
import type { KnowledgeArticle } from "@/stores/knowledgeBaseStore";
import type { PurchaseOrder } from "@/stores/purchasesStore";
import type { TeamMember } from "@/stores/teamStore";
import type { FinancialDocument } from "@/stores/financialDocumentsStore";

export type ApiWhatsappInstance = WhatsappInstance & { id: string };

export interface RestServiceOptions {
  /** Base resource path (without leading slash) — e.g. "tasks". */
  resource: string;
  /** Domain key used to derive the reactive queryKey for `useAll()`. */
  domain: DomainKey;
  /** Override schema for this domain (defaults to REST_SCHEMAS[domain]). */
  schema?: ZodTypeAny;
}

function extractItems<T>(payload: unknown): T[] {
  payload = unwrapEnvelope(payload);
  if (Array.isArray(payload)) return payload as T[];
  if (payload && typeof payload === "object") {
    const obj = payload as { items?: T[]; data?: T[] };
    if (Array.isArray(obj.items)) return obj.items;
    if (Array.isArray(obj.data)) return obj.data;
  }
  return [];
}

function normalizePaginated<T>(
  payload: unknown,
  params: PaginationParams,
): PaginatedResult<T> {
  payload = unwrapEnvelope(payload);
  const items = extractItems<T>(payload);
  const obj = (payload ?? {}) as { total?: number; page?: number; pageSize?: number };
  return {
    items,
    total: obj.total ?? items.length,
    page: obj.page ?? params.page ?? 1,
    pageSize: obj.pageSize ?? params.pageSize ?? items.length,
  };
}

export function createRestCrudService<T extends { id: string }>(
  opts: RestServiceOptions,
): ICrudService<T> {
  const base = `/api/${opts.resource}`;
  const schema = opts.schema ?? REST_SCHEMAS[opts.domain];

  function validateOne(v: unknown): T {
    v = unwrapEnvelope(v);
    if (!schema) return v as T;
    const parsed = schema.safeParse(v);
    if (!parsed.success) {
      throw new ApiError({
        code: "parse",
        message: `Resposta inválida para ${opts.resource}.`,
        details: { issues: parsed.error.flatten() },
      });
    }
    return parsed.data as T;
  }
  function validateMany(list: unknown[]): T[] {
    if (!schema) return list as T[];
    return list.map((it) => validateOne(it));
  }

  return {
    async list() {
      const data = await api.get<unknown>(base);
      return validateMany(extractItems<T>(data));
    },
    async getById(id) {
      const data = await api.get<unknown>(`${base}/${encodeURIComponent(id)}`);
      return validateOne(data);
    },
    async create(data) {
      const res = await api.post<unknown>(base, data);
      return validateOne(res);
    },
    async update(id, patch) {
      const res = await api.patch<unknown>(`${base}/${encodeURIComponent(id)}`, patch);
      return validateOne(res);
    },
    async delete(id) {
      await api.delete<void>(`${base}/${encodeURIComponent(id)}`);
    },
    async search(params: SearchParams) {
      const data = await api.get<unknown>(base, {
        query: {
          q: params.query,
          page: params.page,
          pageSize: params.pageSize,
          ...(params.filters as Record<string, string | number | boolean> | undefined),
        },
      });
      return validateMany(extractItems<T>(data));
    },
    async paginate(params: PaginationParams) {
      const data = await api.get<unknown>(base, {
        query: { page: params.page, pageSize: params.pageSize },
      });
      const norm = normalizePaginated<T>(data, params);
      return { ...norm, items: validateMany(norm.items) };
    },
    useAll() {
      const { tenant } = useTenant();
      const query = useQuery({
        queryKey: queryKeys.list(opts.domain, tenant.company.id),
        queryFn: async () => {
          const d = await api.get<unknown>(base);
          return validateMany(extractItems<T>(d));
        },
      });
      return query.data ?? [];
    },
  };
}

function unwrapEnvelope<T = unknown>(payload: T): unknown {
  if (payload && typeof payload === "object" && "data" in payload) {
    return (payload as { data?: unknown }).data;
  }
  return payload;
}

/**
 * F2-I4: cliente, produto, oportunidade e contrato saíram do JSON genérico (`workspace_records`) e
 * respondem 410 depois da I3. Eles vêm dos domínios novos (`src/features/{parties,catalog,crm,sales}`),
 * nunca daqui; `src/test/legacy-front-sweep.test.ts` reprova a volta.
 * F3-C6: o financeiro antigo (rota raiz e catálogos genéricos) também saiu; títulos, categorias e centros de custo vêm de
 * `src/features/finance*` (`/api/finance/titles`, `/categories`, `/cost-centers`) e `legacy-finance-front-sweep.test.ts` reprova a volta.
 */
export type MovedDomainKey = "contacts" | "products" | "crm" | "contracts" | "finance";
export type RestDomainKey = Exclude<DomainKey, MovedDomainKey>;

/**
 * Domain -> resource path mapping. Kept centralized so tests / future
 * integrations have a single source of truth.
 */
export const REST_RESOURCES: Record<RestDomainKey, string> = {
  tasks: "tasks",
  inventory: "inventory",
  calendar: "calendar",
  whatsapp: "whatsapp",
  automations: "automations",
  documents: "documents",
  agents: "agents",
  knowledge: "knowledge",
  purchases: "purchases",
  modules: "modules",
  reports: "reports",
  companies: "companies",
  users: "users",
  financialDocuments: "financial-documents",
};

function build<T extends { id: string }>(domain: RestDomainKey): ICrudService<T> {
  return createRestCrudService<T>({ resource: REST_RESOURCES[domain], domain });
}

export interface RestProviderShape {
  tasks: ICrudService<Task>;
  inventory: ICrudService<InventoryMovement>;
  calendar: ICrudService<Appointment>;
  modules: ICrudService<BusinessModule>;
  companies: ICrudService<Company>;
  users: ICrudService<TeamMember>;
  whatsapp: ICrudService<ApiWhatsappInstance>;
  automations: ICrudService<Automation>;
  knowledge: ICrudService<KnowledgeArticle>;
  agents: ICrudService<Agent>;
  documents: ICrudService<SofiaDocument>;
  purchases: ICrudService<PurchaseOrder>;
  financialDocuments: ICrudService<FinancialDocument>;
}

export const RestProvider: RestProviderShape = {
  tasks: build<Task>("tasks"),
  inventory: build<InventoryMovement>("inventory"),
  calendar: build<Appointment>("calendar"),
  modules: build<BusinessModule>("modules"),
  companies: build<Company>("companies"),
  users: build<TeamMember>("users"),
  whatsapp: build<ApiWhatsappInstance>("whatsapp"),
  automations: build<Automation>("automations"),
  knowledge: build<KnowledgeArticle>("knowledge"),
  agents: build<Agent>("agents"),
  documents: build<SofiaDocument>("documents"),
  purchases: build<PurchaseOrder>("purchases"),
  financialDocuments: build<FinancialDocument>("financialDocuments"),
};
