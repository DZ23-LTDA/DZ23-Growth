import { useMemo } from "react";

import { useAccess } from "@/features/access/useAccess";

import { useLocationLookup, useProductLookup, useSupplierLookup } from "./hooks";

/**
 * F5-F1 — nomes de fornecedor, produto e depósito para as telas de Compras. Cada lista só é pedida a quem pode ver o
 * cadastro dela (um 403 abria o aviso global "Acesso restrito"): sem acesso, a tela mostra um texto neutro no lugar do nome.
 */
export function useSupplierNames() {
  const { can } = useAccess();
  const query = useSupplierLookup(can("suppliers"));
  const suppliers = useMemo(() => (query.data ?? []).map((party) => ({ id: party.id, name: party.name })), [query.data]);
  const names = useMemo(() => new Map(suppliers.map((supplier) => [supplier.id, supplier.name])), [suppliers]);
  return { suppliers, nameOf: (id: string) => names.get(id) ?? "Fornecedor", isLoading: query.isPending && can("suppliers"), canSee: can("suppliers") };
}

export function useProductNames() {
  const { can } = useAccess();
  const query = useProductLookup(can("products"));
  const products = useMemo(() => (query.data ?? []).filter((item) => item.active).map((item) => ({ id: item.id, name: item.name, sku: item.sku, unit: item.unit })), [query.data]);
  const byId = useMemo(() => new Map((query.data ?? []).map((item) => [item.id, item])), [query.data]);
  return {
    products,
    nameOf: (id: string) => byId.get(id)?.name ?? "Produto",
    /** F5-J2D (T3): o nome do cadastro, ou `undefined` quando o item não está no cadastro visível (sem adivinhar o texto neutro). */
    knownNameOf: (id: string): string | undefined => byId.get(id)?.name,
    unitOf: (id: string): string | undefined => byId.get(id)?.unit,
    isLoading: query.isPending && can("products"),
    canSee: can("products"),
  };
}

/**
 * Depósitos pela rota de COMPRAS (`GET /api/purchases/locations`, P-d): basta ver compras. Quem só compra (sem acesso ao
 * estoque) escolhe o depósito do pedido; o servidor devolve só os da empresa e da unidade da pessoa, sem saldo nem custo.
 */
export function useLocationNames() {
  const { can } = useAccess();
  const canSee = can("purchases");
  const query = useLocationLookup(canSee);
  const locations = useMemo(() => query.data ?? [], [query.data]);
  const names = useMemo(() => new Map(locations.map((location) => [location.id, location.name])), [locations]);
  return { locations, nameOf: (id: string) => names.get(id) ?? "Depósito", isLoading: query.isPending && canSee, canSee };
}
