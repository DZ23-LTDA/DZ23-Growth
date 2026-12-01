import type { KeyboardEvent, ReactNode } from "react";

import { DemoBadge } from "@/components/ds/DemoBadge";
import { useWideLayout } from "@/components/ds/useWideLayout";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { cn } from "@/lib/utils";

export interface DataTableColumn<T> {
  id: string;
  header: string;
  cell: (row: T) => ReactNode;
  className?: string;
}

/**
 * `loading` mostra esqueleto; `ready` mostra as linhas (ou `emptyState` se não houver nenhuma).
 * Erro, sem permissão, offline e desatualizado ficam com o `ScreenState` (F1-B3) em volta da tabela.
 */
export type DataTableState = "loading" | "ready";

export interface DataTableProps<T> {
  /** Nome acessível da tabela/lista (ex.: "Clientes"). */
  label: string;
  columns: DataTableColumn<T>[];
  rows: T[];
  getRowId: (row: T) => string;
  state: DataTableState;
  emptyState: ReactNode;
  onRowClick?: (row: T) => void;
  /**
   * Linha de demonstração (selo "Demonstração"). Sem a função, vale o rótulo que o servidor grava
   * nos dados de demonstração (F1-F3): `__demo === true` no registro.
   */
  isDemo?: (row: T) => boolean;
}

/** Registro de demonstração vindo do servidor (F1-F3): só o booleano `true` conta. */
function isDemoRecord(row: unknown): boolean {
  return typeof row === "object" && row !== null && (row as { __demo?: unknown }).__demo === true;
}

/** Controles que têm ação própria: o clique/tecla neles não é da linha (F1-FIX1). */
const INTERACTIVE_SELECTOR =
  'a[href], button, input, select, textarea, summary, label, [contenteditable=""], [contenteditable="true"], [role="button"], [role="link"], [role="checkbox"], [role="switch"], [role="menuitem"], [role="textbox"], [role="combobox"]';

/** O evento veio de um controle DENTRO da linha (não da própria linha)? */
function fromInnerControl(event: { target: EventTarget | null; currentTarget: EventTarget | null }): boolean {
  const target = event.target;
  if (!(target instanceof Element)) return false;
  const control = target.closest(INTERACTIVE_SELECTOR);
  return control !== null && control !== event.currentTarget;
}

function activateOnKey(event: KeyboardEvent, run: () => void) {
  if (fromInnerControl(event)) return;
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    run();
  }
}

/** Tabela do design system (F1-B2): `<table>` em ≥ 640 px, lista de cartões abaixo. */
export function DataTable<T>({
  label,
  columns,
  rows,
  getRowId,
  state,
  emptyState,
  onRowClick,
  isDemo = isDemoRecord,
}: DataTableProps<T>) {
  // A partir de 640 px a tabela cabe; abaixo vira lista de cartões (sem rolagem horizontal da página).
  const wide = useWideLayout();

  if (state === "loading") {
    return (
      <div role="status" aria-busy="true" aria-label={label} className="space-y-2">
        <span className="sr-only">Carregando…</span>
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-10 w-full" />
        ))}
      </div>
    );
  }

  if (rows.length === 0) {
    return <>{emptyState}</>;
  }

  if (wide) {
    return (
      <Table aria-label={label}>
        <TableHeader>
          <TableRow>
            {columns.map((column) => (
              <TableHead key={column.id} scope="col" className={column.className}>
                {column.header}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => {
            const demo = isDemo(row);
            const open = onRowClick ? () => onRowClick(row) : undefined;
            return (
              <TableRow
                key={getRowId(row)}
                tabIndex={open ? 0 : undefined}
                onClick={open ? (event) => { if (!fromInnerControl(event)) open(); } : undefined}
                onKeyDown={open ? (event) => activateOnKey(event, open) : undefined}
                className={cn(
                  open &&
                    "cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus",
                )}
              >
                {columns.map((column, index) => (
                  <TableCell key={column.id} className={column.className}>
                    {index === 0 && demo ? (
                      <span className="flex flex-wrap items-center gap-2">
                        {column.cell(row)}
                        <DemoBadge />
                      </span>
                    ) : (
                      column.cell(row)
                    )}
                  </TableCell>
                ))}
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    );
  }

  return (
    <ul role="list" aria-label={label} className="space-y-2">
      {rows.map((row) => {
        const demo = isDemo(row);
        const content = (
          <>
            {demo ? (
              <span className="mb-1 block">
                <DemoBadge />
              </span>
            ) : null}
            {columns.map((column) => (
              <span key={column.id} className="block break-words">
                <span className="block text-xs text-muted-foreground">{column.header}</span>
                <span className="block text-sm text-foreground">{column.cell(row)}</span>
              </span>
            ))}
          </>
        );
        return (
          <li key={getRowId(row)} className="rounded-lg border border-border bg-background">
            {onRowClick ? (
              <button
                type="button"
                onClick={(event) => { if (!fromInnerControl(event)) onRowClick(row); }}
                className="block w-full cursor-pointer space-y-2 p-3 text-left"
              >
                {content}
              </button>
            ) : (
              <div className="space-y-2 p-3">{content}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
