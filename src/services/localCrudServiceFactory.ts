/**
 * Generic local-draft CRUD service factory.
 *
 * Wraps a Zustand store and exposes the standard ICrudService surface for
 * explicitly local-only modules. Production API mode must not use this to mask
 * a missing backend contract.
 */

import type { StoreApi, UseBoundStore } from "zustand";
import type {
  ICrudService,
  PaginatedResult,
  PaginationParams,
  SearchParams,
} from "@/services/types";

export interface LocalCrudServiceAdapter<S, T> {
  /** Read the items array from a store snapshot. */
  read: (state: S) => T[];
  /** Imperative create on the store. */
  create: (state: S, data: Partial<T>) => T;
  /** Imperative update on the store. */
  update: (state: S, id: string, patch: Partial<T>) => void;
  /** Imperative delete on the store. */
  remove: (state: S, id: string) => void;
  /** Optional custom search predicate; default matches across stringified fields. */
  searchPredicate?: (item: T, query: string) => boolean;
}

const defaultSearch = <T,>(item: T, q: string) =>
  JSON.stringify(item).toLowerCase().includes(q.toLowerCase());

export function createLocalCrudService<S, T extends { id: string }>(
  useStore: UseBoundStore<StoreApi<S>>,
  adapter: LocalCrudServiceAdapter<S, T>,
): ICrudService<T> {
  const snap = () => useStore.getState();
  const items = () => adapter.read(snap());

  return {
    async list() {
      return items();
    },
    async getById(id) {
      return items().find((i) => i.id === id);
    },
    async create(data) {
      return adapter.create(snap(), data as Partial<T>);
    },
    async update(id, patch) {
      adapter.update(snap(), id, patch as Partial<T>);
      return items().find((i) => i.id === id);
    },
    async delete(id) {
      adapter.remove(snap(), id);
    },
    async search(params: SearchParams) {
      const all = items();
      const q = (params.query ?? "").trim();
      const predicate = adapter.searchPredicate ?? defaultSearch;
      const filtered = q ? all.filter((i) => predicate(i, q)) : all;
      const { page = 1, pageSize = filtered.length } = params;
      const start = (page - 1) * pageSize;
      return filtered.slice(start, start + pageSize);
    },
    async paginate(params: PaginationParams): Promise<PaginatedResult<T>> {
      const all = items();
      const { page = 1, pageSize = 20 } = params;
      const start = (page - 1) * pageSize;
      return {
        items: all.slice(start, start + pageSize),
        total: all.length,
        page,
        pageSize,
      };
    },
    useAll() {
      return useStore(adapter.read);
    },
  };
}
