import { forwardRef, useId, useState, type SelectHTMLAttributes } from "react";

import { useFieldControlId } from "@/components/ds/field-context";
import { ScreenState } from "@/components/ds/ScreenState";
import { isForbidden } from "@/components/ds/useScreenState";
import { Button } from "@/components/ui/button";
import { RestrictedField } from "@/features/access/Restricted";
import { useAccess } from "@/features/access/useAccess";
import { cn } from "@/lib/utils";
import { SearchPicker } from "@/features/sales/SearchPicker";

import { useProductSearch } from "./hooks";

/**
 * F5-F2 — peças pequenas das telas de estoque: lista nativa (sem portal, abre o seletor do celular e cabe em 390 px),
 * mensagem de erro, estados de consulta, paginação e escolha de produto.
 */
export const NativeSelect = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(({ className, id, ...props }, ref) => {
  const fieldId = useFieldControlId();
  return (
    <select
      ref={ref}
      id={id ?? fieldId}
      className={cn(
        "flex h-9 w-full cursor-pointer rounded-md border border-input bg-background px-3 py-1 text-base shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 md:text-sm",
        className,
      )}
      {...props}
    />
  );
});
NativeSelect.displayName = "NativeSelect";

/** Mensagem de erro de um campo ou de uma ação (anunciada pelo leitor de tela). */
export function InlineError({ id, children }: { id?: string; children?: string | null }) {
  if (!children) return null;
  return (
    <p id={id} role="alert" className="text-sm font-medium text-danger">
      {children}
    </p>
  );
}

interface QueryLike {
  isPending: boolean;
  isError: boolean;
  error: unknown;
  refetch: () => unknown;
}

/** Carregando, sem permissão (403) ou erro com "Tentar de novo": o que a lista mostra no lugar dos dados. */
export function QueryProblem({ query, loading }: { query: QueryLike; loading: string }) {
  if (query.isPending) return <ScreenState kind="loading" title={loading} headingLevel="h2" />;
  if (isForbidden(query.error)) {
    return (
      <ScreenState
        kind="forbidden"
        headingLevel="h2"
        description="O seu perfil de acesso não inclui esta parte do estoque. Peça acesso a quem administra a empresa."
      />
    );
  }
  return <ScreenState kind="error" headingLevel="h2" action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />;
}

/** Anterior / Próxima, com a página e o total de páginas que o servidor informou (nada de cortar a lista em silêncio). */
export function Pager({ page, pageSize, total, onPage }: { page: number; pageSize: number; total: number; onPage: (page: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / Math.max(1, pageSize)));
  if (pages <= 1) return null;
  return (
    <nav aria-label="Páginas" className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <Button type="button" variant="outline" size="sm" disabled={page <= 1} onClick={() => onPage(page - 1)}>Anterior</Button>
      <span className="text-muted-foreground">{`Página ${page} de ${pages}`}</span>
      <Button type="button" variant="outline" size="sm" disabled={page >= pages} onClick={() => onPage(page + 1)}>Próxima</Button>
    </nav>
  );
}

export interface ProductChoice {
  id: string;
  name: string;
}

/**
 * Escolha de produto: busca por nome, SKU ou código no catálogo. Escolhido, mostra o nome e um "Trocar" (sem rolar lista
 * de milhares de produtos).
 */
export function ProductPicker({ label = "Produto", value, onChange, error }: { label?: string; value: ProductChoice | null; onChange: (value: ProductChoice | null) => void; error?: string }) {
  const [text, setText] = useState("");
  const labelId = useId();
  const { can } = useAccess();
  if (value) {
    return (
      <div role="group" aria-labelledby={labelId} className="space-y-1.5">
        <span id={labelId} className="text-sm font-medium leading-none">{label}</span>
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
          <p className="min-w-0 break-words text-sm font-medium">{value.name}</p>
          <Button type="button" variant="outline" size="sm" aria-label={`Trocar ${label.toLowerCase()}`} onClick={() => { onChange(null); setText(""); }}>Trocar</Button>
        </div>
      </div>
    );
  }
  if (!can("products")) return <RestrictedField label={label} what="você não vê os produtos, então não dá para escolher um aqui" />;
  return (
    <SearchPicker
      label={label}
      value={text}
      onChange={setText}
      chosen={false}
      useResults={useProductSearch}
      onPick={(option) => { setText(""); onChange({ id: option.id, name: option.label }); }}
      listLabel="Produtos encontrados"
      placeholder="Digite o nome ou o código do produto"
      {...(error ? { error } : {})}
    />
  );
}
