/**
 * Ergonomic adapter on top of the `createEntityHooks` quartet
 * (useList/useCreate/useUpdate/useRemove). Exposes the legacy
 * `{ items, create, update, remove }` surface that pages used to read from
 * Zustand stores — so page migration becomes a one-line swap while routing
 * every read/write through TanStack Query + the DataProvider.
 *
 * Pages MUST consume this (or the underlying quartet) instead of touching
 * stores directly.
 */

import type { ICrudService } from "@/services/types";

type Hooks<T> = ReturnType<
  typeof import("@/services/hooks/createEntityHooks").createEntityHooks<T>
>;

export function useEntityCrud<T extends { id: string }>(
  hooks: Hooks<T>,
) {
  const list = (hooks as Hooks<T>).useList();
  const createM = (hooks as Hooks<T>).useCreate();
  const updateM = (hooks as Hooks<T>).useUpdate();
  const removeM = (hooks as Hooks<T>).useRemove();

  return {
    items: (list.data ?? []) as T[],
    isLoading: list.isLoading,
    isError: list.isError,
    refresh: () => list.refetch(),
    create: (data: Partial<T>) => createM.mutate(data),
    createAsync: (data: Partial<T>) => createM.mutateAsync(data),
    update: (id: string, patch: Partial<T>) => updateM.mutate({ id, patch }),
    updateAsync: (id: string, patch: Partial<T>) => updateM.mutateAsync({ id, patch }),
    remove: (id: string) => removeM.mutate(id),
    removeAsync: (id: string) => removeM.mutateAsync(id),
  };
}

export type { ICrudService };
