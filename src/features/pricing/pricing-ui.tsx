import { useId, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";

import { Field } from "@/components/ds/Field";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RestrictedField } from "@/features/access/Restricted";
import { useAccess } from "@/features/access/useAccess";
import { listCatalogItems, type CatalogItem } from "@/features/catalog/api";
import { describedBy } from "@/features/catalog/catalog-form";
import { FieldError } from "@/features/catalog/fields";

import { usePricingCompanyId } from "./pricing-hooks";
import { useDebounced } from "@/hooks/useDebounced";

/**
 * F2-G4 — componentes comuns dos painéis de Configurações › Vendas: campo de texto com erro
 * ligado, busca de item do catálogo, confirmação de exclusão e selo de situação. Ganchos e formatos
 * ficam em `pricing-hooks.ts`.
 */

export interface TextFieldProps {
  id: string;
  label: ReactNode;
  value: string;
  onChange: (value: string) => void;
  error?: string;
  help?: string;
  disabled?: boolean;
  inputMode?: "decimal" | "numeric" | "email" | "text";
  type?: "text" | "date" | "email";
  placeholder?: string;
  maxLength?: number;
}

/** Rótulo visível + campo + ajuda + erro, tudo ligado por `aria-describedby`. */
export function TextField({ id, label, value, onChange, error, help, disabled, inputMode, type = "text", placeholder, maxLength }: TextFieldProps) {
  const errorId = `${id}-erro`;
  const helpId = `${id}-ajuda`;
  return (
    <div className="space-y-1">
      <Field label={label} id={id}>
        <Input
          id={id}
          type={type}
          value={value}
          disabled={disabled}
          inputMode={inputMode}
          placeholder={placeholder}
          maxLength={maxLength}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy(help && helpId, error && errorId)}
          onChange={(event) => onChange(event.target.value)}
        />
      </Field>
      {help ? <p id={helpId} className="text-xs text-muted-foreground">{help}</p> : null}
      <FieldError id={errorId} message={error} />
    </div>
  );
}

export interface CatalogItemSearchProps {
  /** Verbo do botão de cada resultado ("Adicionar", "Escolher"). */
  actionLabel: string;
  onPick: (item: CatalogItem) => void;
  /** Ids que não aparecem nos resultados (já escolhidos). */
  exclude?: ReadonlySet<string>;
  error?: string;
}

/** Busca no catálogo (nome, SKU, GTIN) com 2 letras ou mais; cada resultado é um botão. */
export function CatalogItemSearch({ actionLabel, onPick, exclude, error }: CatalogItemSearchProps) {
  const baseId = useId();
  const companyId = usePricingCompanyId();
  const { can } = useAccess();
  const [term, setTerm] = useState("");
  const query = useDebounced(term.trim(), 250);
  const search = useQuery({
    queryKey: ["catalog", companyId, "items", { q: query, active: true, pageSize: 20, origem: "precos" }],
    queryFn: () => listCatalogItems({ q: query, active: true, pageSize: 20 }),
    enabled: can("products") && query.length >= 2,
    staleTime: 30_000,
  });
  if (!can("products")) return <RestrictedField label="Buscar item" what="você não vê os produtos e serviços, então não dá para escolher um aqui" error={error} />;
  const results = (search.data?.items ?? []).filter((item) => !exclude?.has(item.id));
  const statusId = `${baseId}-situacao`;
  let status = "Digite 2 letras ou mais do nome, SKU ou código de barras.";
  if (query.length >= 2) {
    if (search.isPending) status = "Buscando…";
    else if (search.isError) status = "Não foi possível buscar no catálogo agora. Tente de novo.";
    else if (results.length === 0) status = "Nenhum item encontrado.";
    else status = `${results.length} ${results.length === 1 ? "item encontrado" : "itens encontrados"}.`;
  }
  return (
    <div className="space-y-2">
      <div className="space-y-1">
        <Field label="Buscar item" id={`${baseId}-busca`}>
          <Input
            id={`${baseId}-busca`}
            type="search"
            value={term}
            autoComplete="off"
            aria-invalid={error ? true : undefined}
            aria-describedby={describedBy(statusId, error && `${baseId}-erro`)}
            onChange={(event) => setTerm(event.target.value)}
          />
        </Field>
        <p id={statusId} role="status" className="text-xs text-muted-foreground">{status}</p>
        <FieldError id={`${baseId}-erro`} message={error} />
      </div>
      {results.length > 0 ? (
        <ul className="divide-y divide-border rounded-md border border-border" aria-label="Resultados da busca">
          {results.map((item) => (
            <li key={item.id} className="flex items-center justify-between gap-3 px-3 py-2">
              <span className="min-w-0">
                <span className="block truncate text-sm font-medium text-foreground">{item.name}</span>
                <span className="block text-xs text-muted-foreground">{item.sku}</span>
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                aria-label={`${actionLabel} ${item.name}`}
                onClick={() => {
                  onPick(item);
                  setTerm("");
                }}
              >
                <Plus className="mr-1 size-4" aria-hidden="true" />
                {actionLabel}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export interface ConfirmDeleteProps {
  open: boolean;
  title: string;
  description: string;
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function ConfirmDelete({ open, title, description, pending, onCancel, onConfirm }: ConfirmDeleteProps) {
  return (
    <AlertDialog open={open} onOpenChange={(next) => !next && onCancel()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>Cancelar</AlertDialogCancel>
          <AlertDialogAction
            disabled={pending}
            onClick={(event) => {
              event.preventDefault();
              onConfirm();
            }}
          >
            Excluir
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** Situação (ativa/inativa) com texto, não só cor. */
export function StatusBadge({ active, feminine = false }: { active: boolean; feminine?: boolean }) {
  const label = active ? (feminine ? "Ativa" : "Ativo") : feminine ? "Inativa" : "Inativo";
  return (
    <span className={active ? "inline-flex rounded-full bg-success/10 px-2 py-0.5 text-xs font-medium text-success" : "inline-flex rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground"}>
      {label}
    </span>
  );
}
