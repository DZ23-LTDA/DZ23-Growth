import { forwardRef, type ReactNode, type SelectHTMLAttributes } from "react";

import { useFieldControlId } from "@/components/ds/field-context";
import { cn } from "@/lib/utils";

/** Lista nativa no estilo do design system: funciona com teclado e leitor de tela e abre o seletor do celular. */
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

/** Erro de um campo ou de uma ação, anunciado pelo leitor de tela. */
export function InlineError({ id, children }: { id?: string; children?: ReactNode }) {
  if (!children) return null;
  return (
    <p id={id} role="alert" className="text-sm font-medium text-danger">
      {children}
    </p>
  );
}

/** Aviso de "só leitura": a pessoa vê, mas o perfil não deixa mudar. */
export function ReadOnlyNote() {
  return (
    <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
      Você pode ver estas configurações, mas o seu perfil não permite mudar. Peça a quem administra a empresa.
    </p>
  );
}
