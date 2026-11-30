/**
 * useGlobalSearch — single hook the Topbar consumes for app-wide search.
 * Aggregates results from multiple entity hooks (contacts, products, tasks,
 * deals, documents, contracts) — pages/components never reach
 * into stores. Empty query returns no results.
 */

import { useMemo } from "react";
import {
  useTasks,
  useDeals,
  useDocuments,
  useContracts,
} from "@/services/hooks";
import { useContacts } from "@/services/hooks/useContacts";
import { useProducts } from "@/services/hooks/useProducts";
import { useEffectiveModuleActiveMap } from "@/features/modules/workspaceModulesApi";

export interface GlobalSearchHit {
  id: string;
  type: "contact" | "product" | "task" | "deal" | "document" | "contract";
  label: string;
  href: string;
  meta?: string;
}

export function useGlobalSearch(query: string) {
  const q = query.trim().toLowerCase();
  const activeModules = useEffectiveModuleActiveMap();
  const contacts = useContacts({ enabled: activeModules.contacts === true });
  const products = useProducts({ enabled: activeModules.products === true });
  const tasks = useTasks({ enabled: activeModules.tasks === true });
  const deals = useDeals({ enabled: activeModules.crm === true });
  const docs = useDocuments({ enabled: activeModules.documents === true });
  const contracts = useContracts({ enabled: activeModules.contracts === true });

  return useMemo<GlobalSearchHit[]>(() => {
    if (!q) return [];
    const hits: GlobalSearchHit[] = [];
    const push = (h: GlobalSearchHit) => hits.length < 50 && hits.push(h);

    for (const c of (contacts.data ?? []) as Array<{ id: string; name: string; email?: string }>) {
      if (c.name?.toLowerCase().includes(q) || c.email?.toLowerCase().includes(q))
        push({ id: c.id, type: "contact", label: c.name, href: "/dashboard/contatos", meta: c.email });
    }
    for (const p of (products.data ?? []) as Array<{ id: string; name: string; sku?: string }>) {
      if (p.name?.toLowerCase().includes(q) || p.sku?.toLowerCase().includes(q))
        push({ id: p.id, type: "product", label: p.name, href: "/dashboard/produtos", meta: p.sku });
    }
    for (const t of (tasks.data ?? []) as Array<{ id: string; title: string }>) {
      if (t.title?.toLowerCase().includes(q))
        push({ id: t.id, type: "task", label: t.title, href: "/dashboard/tarefas" });
    }
    for (const d of deals.data ?? []) {
      const label = d.contact || d.company || d.id;
      const searchable = [d.company, d.contact, d.phone, d.source, d.owner, d.notes].filter(Boolean).join(" ").toLowerCase();
      if (searchable.includes(q))
        push({ id: d.id, type: "deal", label, href: "/dashboard/vendas", meta: d.company });
    }
    for (const d of (docs.data ?? []) as Array<{ id: string; name: string }>) {
      if (d.name?.toLowerCase().includes(q))
        push({ id: d.id, type: "document", label: d.name, href: "/documentos" });
    }
    for (const c of (contracts.data ?? []) as Array<{ id: string; title: string; clientName: string }>) {
      if (c.title?.toLowerCase().includes(q) || c.clientName?.toLowerCase().includes(q))
        push({ id: c.id, type: "contract", label: c.title, href: "/contratos", meta: c.clientName });
    }
    return hits;
  }, [q, contacts.data, products.data, tasks.data, deals.data, docs.data, contracts.data]);
}
