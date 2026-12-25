/**
 * F6-F2B — leituras dos cadastros que os filtros do construtor usam (cliente, fornecedor, produto, vendedor, depósito, unidade, centro de
 * custo). São as MESMAS rotas que os seletores do resto do app já usam (`/api/parties`, `/api/catalog/items`, `/api/salespeople`,
 * `/api/inventory/v2/locations`, `/api/purchases/locations`, `/api/business-units`, `/api/finance/cost-centers`): o servidor aplica o acesso
 * de cada uma, e a tela ainda esconde a busca de quem não vê o cadastro. Nada é somado nem decidido aqui.
 */
import { api } from "@/lib/api";

export interface CadastroOption { id: string; label: string; detail?: string }

const QUIET = { skipGlobalErrorHandler: true } as const;
export const CADASTRO_SEARCH_PAGE_SIZE = 20;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === "string" ? value : "");

function unwrap(raw: unknown): unknown {
  if (isRecord(raw) && "success" in raw && "data" in raw) return raw.data;
  return raw;
}

/** `{ items: [...] }` ou a lista direto (`/api/business-units` devolve a lista). */
function itemsOf(raw: unknown): Record<string, unknown>[] {
  const data = unwrap(raw);
  const list = Array.isArray(data) ? data : isRecord(data) && Array.isArray(data.items) ? data.items : [];
  return list.filter(isRecord);
}

function withId(items: Record<string, unknown>[], label: (item: Record<string, unknown>) => string, detail?: (item: Record<string, unknown>) => string): CadastroOption[] {
  return items.flatMap((item) => {
    const id = text(item.id);
    const name = label(item);
    if (id === "" || name === "") return [];
    const extra = detail?.(item) ?? "";
    return [{ id, label: name, ...(extra !== "" ? { detail: extra } : {}) }];
  });
}

/* Pessoas */

export type PartyRoleParam = "customer" | "supplier";

const partyLabel = (party: Record<string, unknown>) => text(party.tradeName) || text(party.name);
const partyDetail = (party: Record<string, unknown>) => (text(party.tradeName) !== "" && text(party.name) !== text(party.tradeName) ? text(party.name) : "");

export async function searchParties(roles: readonly PartyRoleParam[], term: string): Promise<CadastroOption[]> {
  const found = await Promise.all(roles.map(async (role) => itemsOf(await api.get("/api/parties", { query: { role, q: term.trim(), active: "true", pageSize: String(CADASTRO_SEARCH_PAGE_SIZE) }, ...QUIET }))));
  const unique = new Map<string, CadastroOption>();
  for (const option of withId(found.flat(), partyLabel, partyDetail)) if (!unique.has(option.id)) unique.set(option.id, option);
  return [...unique.values()].slice(0, CADASTRO_SEARCH_PAGE_SIZE);
}

export async function partyName(id: string): Promise<string | null> {
  const data = unwrap(await api.get(`/api/parties/${encodeURIComponent(id)}`, QUIET));
  return isRecord(data) ? partyLabel(data) || null : null;
}

/* Produtos */

export async function searchProducts(term: string): Promise<CadastroOption[]> {
  return withId(itemsOf(await api.get("/api/catalog/items", { query: { q: term.trim(), active: "true", pageSize: String(CADASTRO_SEARCH_PAGE_SIZE) }, ...QUIET })), (item) => text(item.name), (item) => text(item.sku));
}

export async function productName(id: string): Promise<string | null> {
  const data = unwrap(await api.get(`/api/catalog/items/${encodeURIComponent(id)}`, QUIET));
  const item = isRecord(data) && isRecord(data.item) ? data.item : null;
  return item ? text(item.name) || null : null;
}

/* Listas pequenas (o texto só filtra o que o servidor devolveu) */

export async function listSalespeople(): Promise<CadastroOption[]> {
  return withId(itemsOf(await api.get("/api/salespeople", { query: { active: "true" }, ...QUIET })), (item) => text(item.name));
}

export async function listBusinessUnits(): Promise<CadastroOption[]> {
  return withId(itemsOf(await api.get("/api/business-units", QUIET)), (item) => text(item.name));
}

export async function listCostCenters(): Promise<CadastroOption[]> {
  return withId(itemsOf(await api.get("/api/finance/cost-centers", { query: { active: "true" }, ...QUIET })), (item) => text(item.name), (item) => text(item.code));
}

/** Depósitos: pelo estoque para quem o vê; quem só compra usa a rota de compras (sem saldo nem custo). */
export async function listLocations(source: "inventory" | "purchases"): Promise<CadastroOption[]> {
  const path = source === "inventory" ? "/api/inventory/v2/locations" : "/api/purchases/locations";
  return withId(itemsOf(await api.get(path, QUIET)).filter((item) => item.active !== false), (item) => text(item.name), (item) => text(item.code));
}
