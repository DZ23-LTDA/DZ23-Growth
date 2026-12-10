import { ChevronDown, ChevronRight, Lock, Plus } from "lucide-react";
import { useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { toast } from "sonner";

import { ScreenBody } from "@/components/ds/ScreenBody";
import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";
import { cn } from "@/lib/utils";

import { errorMessage, type CategoryKind, type FinanceCategory } from "./api";
import { depthOf, MAX_CATEGORY_DEPTH } from "./category-depth";
import { CategoryPanel } from "./CategoryPanel";
import { InlineError, ReadOnlyNote } from "./fields";
import { useCategories, useDeactivateCategory, useReactivateCategory } from "./hooks";
import { DRE_GROUP_LABELS, lockReason } from "./labels";

interface Node { category: FinanceCategory; depth: number; children: Node[]; parent: Node | null }

function buildTree(list: readonly FinanceCategory[]): Node[] {
  const nodes = new Map<string, Node>(list.map((category) => [category.id, { category, depth: 1, children: [], parent: null }]));
  const roots: Node[] = [];
  const sorter = (a: Node, b: Node) => a.category.position - b.category.position || a.category.name.localeCompare(b.category.name, "pt-BR");
  for (const node of nodes.values()) {
    const parent = node.category.parentId ? nodes.get(node.category.parentId) : undefined;
    if (parent) { node.parent = parent; parent.children.push(node); } else roots.push(node);
  }
  const assign = (items: Node[], depth: number) => { items.sort(sorter); for (const n of items) { n.depth = depth; assign(n.children, depth + 1); } };
  assign(roots, 1);
  return roots;
}

function visibleNodes(roots: Node[], expanded: ReadonlySet<string>): Node[] {
  const out: Node[] = [];
  const walk = (items: Node[]) => { for (const n of items) { out.push(n); if (expanded.has(n.category.id)) walk(n.children); } };
  walk(roots);
  return out;
}

/**
 * Configurações › Categorias: o plano de categorias em árvore (receita e despesa), com o grupo do DRE em palavras e o
 * cadeado nas categorias do sistema. A árvore se navega pelo teclado (setas, Home, End, Enter); as ações da categoria
 * escolhida ficam no cartão logo abaixo.
 */
export function CategoriesTree() {
  const { can } = useAccess();
  const canEdit = can("finance_setup", "edit");
  const query = useCategories();
  const deactivate = useDeactivateCategory();
  const reactivate = useReactivateCategory();
  const [kind, setKind] = useState<CategoryKind>("despesa");
  const [showInactive, setShowInactive] = useState(false);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [panel, setPanelState] = useState<{ editing: FinanceCategory | null; parentId: string | null } | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const setPanel = (next: { editing: FinanceCategory | null; parentId: string | null }) => { setPanelState(next); setPanelOpen(true); };
  const [actionError, setActionError] = useState<string | null>(null);
  const treeId = useId();
  const refs = useRef(new Map<string, HTMLLIElement>());

  const all = useMemo(() => query.data ?? [], [query.data]);
  const byId = useMemo(() => new Map(all.map((c) => [c.id, c])), [all]);
  const shown = useMemo(() => all.filter((c) => c.kind === kind && (showInactive || c.active)), [all, kind, showInactive]);
  const roots = useMemo(() => buildTree(shown), [shown]);
  const expanded = useMemo(() => new Set(shown.filter((c) => !collapsed.has(c.id)).map((c) => c.id)), [shown, collapsed]);
  const flat = useMemo(() => visibleNodes(roots, expanded), [roots, expanded]);
  const selected = selectedId ? byId.get(selectedId) ?? null : null;
  const tabStop = flat.find((n) => n.category.id === focusId)?.category.id ?? flat[0]?.category.id ?? null;

  const focusNode = (id: string) => { setFocusId(id); refs.current.get(id)?.focus(); };
  const toggle = (id: string, open: boolean) => setCollapsed((current) => { const next = new Set(current); if (open) next.delete(id); else next.add(id); return next; });

  const onKeyDown = (event: KeyboardEvent<HTMLLIElement>, node: Node) => {
    const index = flat.indexOf(node);
    const id = node.category.id;
    const hasChildren = node.children.length > 0;
    switch (event.key) {
      case "ArrowDown": event.preventDefault(); if (flat[index + 1]) focusNode(flat[index + 1]!.category.id); break;
      case "ArrowUp": event.preventDefault(); if (flat[index - 1]) focusNode(flat[index - 1]!.category.id); break;
      case "Home": event.preventDefault(); focusNode(flat[0]!.category.id); break;
      case "End": event.preventDefault(); focusNode(flat[flat.length - 1]!.category.id); break;
      case "ArrowRight":
        event.preventDefault();
        if (hasChildren && !expanded.has(id)) toggle(id, true);
        else if (hasChildren) focusNode(node.children[0]!.category.id);
        break;
      case "ArrowLeft":
        event.preventDefault();
        if (hasChildren && expanded.has(id)) toggle(id, false);
        else if (node.parent) focusNode(node.parent.category.id);
        break;
      case "Enter":
      case " ":
        event.preventDefault();
        setSelectedId(id);
        break;
      default:
    }
  };

  const run = async (action: () => Promise<unknown>, done: string) => {
    setActionError(null);
    try { await action(); toast.success(done); } catch (error) { setActionError(errorMessage(error)); }
  };

  const selectedNode = selected ? flat.find((n) => n.category.id === selected.id) : undefined;
  const canAddChild = selected ? selected.active && depthOf(selected, byId) < MAX_CATEGORY_DEPTH : false;
  const systemReason = selected?.systemKey ? lockReason(selected.systemKey) : null;

  return (
    <div className="space-y-4">
      {!canEdit ? <ReadOnlyNote /> : null}
      <ScreenBody
        query={query}
        isEmpty={(data) => (data as FinanceCategory[]).length === 0}
        empty={{ title: "Nenhuma categoria ainda", description: "Categorias organizam o que entra e o que sai e montam o seu resultado (DRE).", action: canEdit ? { label: "Nova categoria", onClick: () => setPanel({ editing: null, parentId: null }) } : undefined }}
        loadingTitle="Carregando as categorias…"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div role="group" aria-label="Tipo de categoria" className="inline-flex rounded-md border border-border p-0.5">
            {(["receita", "despesa"] as const).map((k) => (
              <button
                key={k}
                type="button"
                aria-pressed={kind === k}
                onClick={() => { setKind(k); setSelectedId(null); setFocusId(null); }}
                className={cn("min-h-9 rounded px-4 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", kind === k ? "bg-primary text-primary-foreground" : "text-foreground hover:bg-muted")}
              >
                {k === "receita" ? "Receitas" : "Despesas"}
              </button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex min-h-9 items-center gap-2 text-sm">
              <input type="checkbox" className="size-4" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} />
              Mostrar desativadas
            </label>
            {canEdit ? (
              <Button type="button" onClick={() => setPanel({ editing: null, parentId: null })}>
                <Plus className="size-4" aria-hidden="true" /> Nova categoria
              </Button>
            ) : null}
          </div>
        </div>

        {flat.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">Nenhuma categoria de {kind === "receita" ? "receita" : "despesa"} {showInactive ? "" : "ativa "}por aqui.</p>
        ) : (
          <ul id={treeId} role="tree" aria-label={kind === "receita" ? "Categorias de receita" : "Categorias de despesa"} className="rounded-lg border border-border bg-card p-1">
            {flat.map((node) => {
              const c = node.category;
              const hasChildren = node.children.length > 0;
              const siblings = node.parent ? node.parent.children : roots;
              return (
                <li
                  key={c.id}
                  ref={(el) => { if (el) refs.current.set(c.id, el); else refs.current.delete(c.id); }}
                  role="treeitem"
                  aria-level={node.depth}
                  aria-posinset={siblings.indexOf(node) + 1}
                  aria-setsize={siblings.length}
                  aria-selected={selected?.id === c.id}
                  {...(hasChildren ? { "aria-expanded": expanded.has(c.id) } : {})}
                  tabIndex={tabStop === c.id ? 0 : -1}
                  onFocus={() => setFocusId(c.id)}
                  onKeyDown={(event) => { if (event.target === event.currentTarget) onKeyDown(event, node); }}
                  onClick={() => { setSelectedId(c.id); setFocusId(c.id); }}
                  style={{ paddingLeft: `${(node.depth - 1) * 20 + 8}px` }}
                  className={cn("flex min-h-11 cursor-pointer items-center gap-2 rounded-md py-1.5 pr-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring", selected?.id === c.id ? "bg-primary/10" : "hover:bg-muted", !c.active && "opacity-60")}
                >
                  <span
                    aria-hidden="true"
                    className="flex size-6 shrink-0 items-center justify-center text-muted-foreground"
                    onClick={(event) => { if (hasChildren) { event.stopPropagation(); toggle(c.id, !expanded.has(c.id)); } }}
                  >
                    {hasChildren ? (expanded.has(c.id) ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />) : null}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block break-words font-medium text-foreground">{c.name}</span>
                    <span className="block break-words text-xs text-muted-foreground">{DRE_GROUP_LABELS[c.dreGroup]}</span>
                  </span>
                  {c.systemKey ? <Lock className="size-4 shrink-0 text-muted-foreground" role="img" aria-label="Categoria do sistema" /> : null}
                  {!c.active ? <span className="shrink-0 rounded bg-muted px-2 py-0.5 text-xs">Desativada</span> : null}
                </li>
              );
            })}
          </ul>
        )}
        <p className="text-xs text-muted-foreground">Use as setas para andar pela lista, → e ← para abrir e fechar, e Enter para escolher.</p>

        {selected ? (
          <section aria-label={`Categoria ${selected.name}`} className="space-y-3 rounded-lg border border-border bg-card p-4">
            <div>
              <h3 className="break-words text-base font-semibold">{selected.name}</h3>
              <p className="text-sm text-muted-foreground">
                {selected.kind === "receita" ? "Receita" : "Despesa"} · aparece em “{DRE_GROUP_LABELS[selected.dreGroup]}”
                {selectedNode?.parent ? ` · dentro de ${selectedNode.parent.category.name}` : ""}
              </p>
            </div>
            {systemReason ? (
              <p id="categoria-motivo" className="flex items-start gap-2 rounded-md border border-border bg-muted/40 p-3 text-sm">
                <Lock className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <span><strong>Categoria do sistema.</strong> {systemReason}</span>
              </p>
            ) : null}
            {canEdit ? (
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" onClick={() => setPanel({ editing: selected, parentId: null })}>Editar</Button>
                {canAddChild ? <Button type="button" variant="outline" onClick={() => setPanel({ editing: null, parentId: selected.id })}>Nova subcategoria</Button> : null}
                {!selected.active ? (
                  <Button type="button" variant="outline" disabled={reactivate.isPending} onClick={() => void run(() => reactivate.mutateAsync(selected.id), "Categoria reativada.")}>Reativar</Button>
                ) : selected.systemKey ? (
                  <Button type="button" variant="outline" aria-disabled="true" aria-describedby="categoria-motivo" onClick={(event) => event.preventDefault()} className="cursor-not-allowed opacity-60">
                    Desativar (travada)
                  </Button>
                ) : (
                  <Button type="button" variant="outline" disabled={deactivate.isPending} onClick={() => void run(() => deactivate.mutateAsync(selected.id), "Categoria desativada.")}>Desativar</Button>
                )}
              </div>
            ) : null}
            <InlineError>{actionError}</InlineError>
          </section>
        ) : null}
      </ScreenBody>

      <CategoryPanel open={panelOpen} onOpenChange={setPanelOpen} editing={panel?.editing ?? null} presetParentId={panel?.parentId ?? null} presetKind={kind} categories={all} />
    </div>
  );
}
