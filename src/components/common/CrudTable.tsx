import { useState, type ReactNode } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { toast } from "sonner";
import { Pencil, Plus, Search, Trash2, Inbox } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenBody } from "@/components/ds/ScreenBody";

interface Column<T> {
  key: string;
  header: string;
  render: (item: T) => ReactNode;
  className?: string;
}

interface Props<T extends { id: string }> {
  title: string;
  description?: string;
  items: T[];
  columns: Column<T>[];
  searchPlaceholder?: string;
  searchKeys?: (keyof T)[];
  filters?: ReactNode;
  onCreate: () => void;
  onEdit: (item: T) => void;
  onDelete: (item: T) => void | Promise<void>;
  extraActions?: (item: T) => ReactNode;
  canEdit?: (item: T) => boolean;
  canDelete?: (item: T) => boolean;
  actionsDisabled?: boolean;
  actionsDisabledMessage?: string;
  emptyLabel?: string;
  emptyTitle?: string;
  emptyDescription?: string;
  emptyFilteredTitle?: string;
  emptyFilteredDescription?: string;
  createLabel?: string;
  isFiltered?: boolean;
  search: string;
  onSearchChange: (v: string) => void;
  /**
   * F1-B7: consulta da lista. Com ela, o corpo segue os estados obrigatórios (carregando, vazio com
   * ação, erro com "Tentar de novo", sem permissão) em vez de mostrar uma tabela vazia.
   */
  query?: UseQueryResult<unknown>;
  /** F1-B7: sem a ação `create` no recurso, o botão "Novo" some (o servidor também nega). */
  canCreate?: boolean;
  /** Conteúdo extra abaixo do cabeçalho (avisos, atalhos da tela). */
  headerExtra?: ReactNode;
}

export function CrudTable<T extends { id: string }>({
  title, description, items, columns, searchPlaceholder, filters,
  onCreate, onEdit, onDelete, extraActions, canEdit, canDelete, actionsDisabled = false, actionsDisabledMessage,
  emptyLabel, emptyTitle, emptyDescription,
  emptyFilteredTitle = "Nenhum resultado para esse filtro",
  emptyFilteredDescription = "Tente ajustar a busca ou limpar os filtros aplicados.",
  createLabel = "Adicionar",
  isFiltered: isFilteredProp,
  search, onSearchChange,
  query, canCreate = true, headerExtra,
}: Props<T>) {
  const [confirmDelete, setConfirmDelete] = useState<T | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const isFiltered = isFilteredProp ?? search.trim().length > 0;
  const finalEmptyTitle = isFiltered ? emptyFilteredTitle : (emptyTitle ?? emptyLabel ?? "Nenhum item");
  const finalEmptyDescription = isFiltered ? emptyFilteredDescription : emptyDescription;

  const surface = (
      <div className="sofia-surface p-4">
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <div className="relative max-w-sm flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input className="pl-9" placeholder={searchPlaceholder ?? "Buscar"}
              value={search} onChange={(e) => onSearchChange(e.target.value)} />
          </div>
          {filters}
        </div>

        {items.length === 0 ? (
          <div className="flex flex-col items-center gap-3 py-12 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-full bg-muted">
              <Inbox className="h-6 w-6 text-muted-foreground" />
            </div>
            <p className="font-medium">{finalEmptyTitle}</p>
            {finalEmptyDescription ? (
              <p className="max-w-md text-sm text-muted-foreground">{finalEmptyDescription}</p>
            ) : null}
            {!isFiltered && canCreate ? (
              <Button onClick={onCreate} className="gap-2" disabled={actionsDisabled}>
                <Plus className="h-4 w-4" /> {createLabel}
              </Button>
            ) : null}
          </div>

        ) : (
          <>
          <div className="hidden overflow-x-auto md:block" data-testid="crud-desktop-table">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
                  {columns.map((c) => (
                    <th key={c.key} className={`py-2 font-medium ${c.className ?? ""}`}>{c.header}</th>
                  ))}
                  <th className="py-2 text-right font-medium">Ações</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.id} className="border-b last:border-0">
                    {columns.map((c) => (
                      <td key={c.key} className={`py-3 ${c.className ?? ""}`}>{c.render(item)}</td>
                    ))}
                    <td className="py-3 text-right">
                      <div className="flex justify-end gap-1">
                        {extraActions?.(item)}
                        {(canEdit?.(item) ?? true) && <Button size="icon" variant="ghost" aria-label="Editar" onClick={() => onEdit(item)} disabled={actionsDisabled}>
                          <Pencil className="h-4 w-4" />
                        </Button>}
                        {(canDelete?.(item) ?? true) && <Button size="icon" variant="ghost" aria-label="Excluir" onClick={() => setConfirmDelete(item)} disabled={actionsDisabled}>
                          <Trash2 className="h-4 w-4 text-destructive" />
                        </Button>}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="space-y-3 md:hidden" data-testid="crud-mobile-list">
            {items.map((item) => (
              <article key={item.id} className="rounded-lg border bg-card p-4">
                <dl className="space-y-2 text-sm">
                  {columns.map((column) => (
                    <div key={column.key} className="flex items-start justify-between gap-4 border-b pb-2 last:border-0 last:pb-0">
                      <dt className="shrink-0 text-muted-foreground">{column.header}</dt>
                      <dd className="min-w-0 text-right font-medium break-words">{column.render(item)}</dd>
                    </div>
                  ))}
                </dl>
                <div className="mt-4 flex flex-wrap justify-end gap-2">
                  {extraActions?.(item)}
                  {(canEdit?.(item) ?? true) && <Button size="sm" variant="outline" onClick={() => onEdit(item)} disabled={actionsDisabled}>
                    <Pencil className="mr-1 h-4 w-4" />Editar
                  </Button>}
                  {(canDelete?.(item) ?? true) && <Button size="sm" variant="outline" onClick={() => setConfirmDelete(item)} disabled={actionsDisabled}>
                    <Trash2 className="mr-1 h-4 w-4 text-destructive" />Excluir
                  </Button>}
                </div>
              </article>
            ))}
          </div>
          </>
        )}
      </div>
  );

  return (
    <div className="space-y-6">
      <PageHeader
        title={title}
        description={description}
        actions={canCreate ? (
          <Button onClick={onCreate} className="gap-2" disabled={actionsDisabled}>
            <Plus className="h-4 w-4" /> Novo
          </Button>
        ) : undefined}
      />
      {headerExtra}
      {actionsDisabled && actionsDisabledMessage ? (
        <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
          {actionsDisabledMessage}
        </p>
      ) : null}

      {query ? (
        <ScreenBody
          query={query}
          isEmpty={(data) => Array.isArray(data) && data.length === 0}
          empty={{
            title: emptyTitle ?? emptyLabel ?? "Nenhum item",
            description: emptyDescription,
            action: canCreate && !actionsDisabled ? { label: createLabel, onClick: onCreate } : undefined,
          }}
        >
          {surface}
        </ScreenBody>
      ) : surface}

      <AlertDialog open={!!confirmDelete} onOpenChange={(o) => !o && setConfirmDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Excluir item?</AlertDialogTitle>
            <AlertDialogDescription>Esta ação é permanente.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isDeleting}>Cancelar</AlertDialogCancel>
            <AlertDialogAction disabled={isDeleting} onClick={async (event) => {
              event.preventDefault();
              if (!confirmDelete) return;
              setIsDeleting(true);
              try {
                await onDelete(confirmDelete);
                toast.success("Removido");
                setConfirmDelete(null);
              } catch {
                toast.error("Não foi possível excluir. Tente novamente.");
              } finally {
                setIsDeleting(false);
              }
            }}>{isDeleting ? "Excluindo..." : "Excluir"}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

export function StatusPill({ tone, children }: { tone?: "green" | "amber" | "red" | "blue" | "gray"; children: ReactNode }) {
  const map: Record<string, string> = {
    green: "bg-emerald-50 text-emerald-700",
    amber: "bg-amber-50 text-amber-700",
    red: "bg-red-50 text-red-700",
    blue: "bg-sky-50 text-sky-700",
    gray: "bg-muted text-muted-foreground",
  };
  return <span className={`rounded-full px-2 py-0.5 text-xs ${map[tone ?? "gray"]}`}>{children}</span>;
}
