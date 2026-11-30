/**
 * Centralized TanStack Query keys and invalidation helpers.
 *
 * Every key is tenant-scoped so cached data is isolated per tenant — matches
 * the namespacing used by `tenantStorage` and the backend tenant boundary.
 *
 * Structured shape per domain:
 *   [domain, tenantId, "list" | "detail", ...args]
 *
 * The legacy shorthand (e.g. `queryKeys.contacts(tenantId)`) is kept as an
 * alias for the `list` variant so existing hooks keep working.
 */

export const DOMAINS = [
  "contacts",
  "products",
  "tasks",
  "crm",
  "finance",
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
  "companies",
  "users",
  "financialDocuments",
] as const;

export type DomainKey = (typeof DOMAINS)[number];

// ---------------------------------------------------------------------------
// Structured key builders
// ---------------------------------------------------------------------------

function domainAll(domain: DomainKey) {
  return [domain] as const;
}
function domainList(domain: DomainKey, tenantId: string) {
  return [domain, tenantId, "list"] as const;
}
function domainDetail(domain: DomainKey, tenantId: string, id: string) {
  return [domain, tenantId, "detail", id] as const;
}

// ---------------------------------------------------------------------------
// Domain-shorthand builders (list-shaped, kept for backward compatibility)
// ---------------------------------------------------------------------------

const shorthand = {
  contacts: (tenantId: string) => domainList("contacts", tenantId),
  contact: (tenantId: string, id: string) => domainDetail("contacts", tenantId, id),

  products: (tenantId: string) => domainList("products", tenantId),
  product: (tenantId: string, id: string) => domainDetail("products", tenantId, id),

  crm: (tenantId: string) => domainList("crm", tenantId),
  tasks: (tenantId: string) => domainList("tasks", tenantId),
  finance: (tenantId: string) => domainList("finance", tenantId),
  inventory: (tenantId: string) => domainList("inventory", tenantId),
  calendar: (tenantId: string) => domainList("calendar", tenantId),
  whatsapp: (tenantId: string) => domainList("whatsapp", tenantId),
  automations: (tenantId: string) => domainList("automations", tenantId),
  documents: (tenantId: string) => domainList("documents", tenantId),
  contracts: (tenantId: string) => domainList("contracts", tenantId),
  agents: (tenantId: string) => domainList("agents", tenantId),
  knowledge: (tenantId: string) => domainList("knowledge", tenantId),
  purchases: (tenantId: string) => domainList("purchases", tenantId),
  modules: (tenantId: string) => domainList("modules", tenantId),
  reports: (tenantId: string) => domainList("reports", tenantId),
  companies: (tenantId: string) => domainList("companies", tenantId),
  users: (tenantId: string) => domainList("users", tenantId),
  financialDocuments: (tenantId: string) => domainList("financialDocuments", tenantId),
} as const;

export const queryKeys = {
  ...shorthand,
  /** Dashboard aggregates are scoped by the canonical company identifier. */
  dashboard: (companyId: string) => ["dashboard", companyId] as const,
  /** All keys for a domain — use with `invalidateQueries` to invalidate
   *  every list/detail cache entry across every tenant. */
  all: domainAll,
  /** Domain list key scoped to the current tenant. */
  list: domainList,
  /** Domain detail key scoped to the current tenant. */
  detail: domainDetail,
} as const;

// ---------------------------------------------------------------------------
// Invalidation map — which sibling domains should refresh after a mutation.
// Keeps cross-cutting cache dependencies explicit and testable.
// ---------------------------------------------------------------------------

export const INVALIDATION_MAP: Partial<Record<DomainKey, DomainKey[]>> = {
  // Creating/updating a contact impacts CRM pipeline cards and tasks lists.
  contacts: ["crm", "tasks"],
  crm: ["contacts", "tasks"],
  // Finance entries appear in reports and dashboards.
  finance: ["reports"],
  // Stock movements affect products.
  inventory: ["products", "reports"],
  purchases: ["inventory", "finance"],
  documents: ["contracts"],
  contracts: ["documents"],
};

/**
 * Helper for services/mutations to compute every list-scoped queryKey that
 * should be invalidated after a mutation on `domain`. Consumers pass the
 * result to `queryClient.invalidateQueries({ queryKey })` for each entry.
 */
export function invalidationKeysFor(domain: DomainKey, companyId: string) {
  const related = INVALIDATION_MAP[domain] ?? [];
  const keys: ReadonlyArray<readonly unknown[]> = [domain, ...related].map((d) => domainList(d, companyId));
  return DASHBOARD_SOURCE_DOMAINS.has(domain)
    ? [...keys, queryKeys.dashboard(companyId)]
    : keys;
}

const DASHBOARD_SOURCE_DOMAINS = new Set<DomainKey>([
  "contacts",
  "crm",
  "tasks",
  "finance",
  "automations",
]);
