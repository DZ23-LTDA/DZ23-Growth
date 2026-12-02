import type { ReactNode, SelectHTMLAttributes } from "react";
import { forwardRef } from "react";
import { AlertTriangle } from "lucide-react";

import { useFieldControlId } from "@/components/ds/field-context";
import { cn } from "@/lib/utils";

/**
 * F2-G2 — peças pequenas dos formulários do catálogo. Lista nativa (`<select>`) em vez do Select do
 * Radix: funciona com teclado e leitor de tela sem portal, abre o seletor do próprio celular e cabe
 * em 390 px. Lê o id do `Field` como os outros controles do design system.
 */
export const NativeSelect = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(
  ({ className, id, ...props }, ref) => {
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
  },
);
NativeSelect.displayName = "NativeSelect";

/** Mensagem de erro de um campo (ligada pelo `aria-describedby`). */
export function FieldError({ id, message }: { id: string; message?: string }) {
  if (!message) return null;
  return <p id={id} className="text-xs font-medium text-danger">{message}</p>;
}

/** Aviso que não impede salvar (ex.: "Sem NCM: a nota fiscal vai pedir."). */
export function FieldWarning({ id, children }: { id: string; children?: ReactNode }) {
  if (!children) return null;
  return (
    <p id={id} className="flex items-start gap-1.5 text-xs text-warning">
      <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}
