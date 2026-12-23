import { useId, type ReactNode } from "react";

import { cn } from "@/lib/utils";

import { restrictedText } from "./restricted-text";

/** FIX-J2: aviso curto quando a tela deixa de pedir um dado que o perfil não vê (o servidor responderia 403). */
export function RestrictedNote({ what, className }: { what: string; className?: string }) {
  return <p className={cn("text-xs text-muted-foreground", className)}>{restrictedText(what)}</p>;
}

/** No lugar de um campo de escolha que ficaria vazio: o mesmo rótulo, o motivo e, se o envio parou nele, a falta. */
export function RestrictedField({ label, what, error }: { label: ReactNode; what: string; error?: string }) {
  const labelId = useId();
  const errorId = useId();
  return (
    <div role="group" aria-labelledby={labelId} aria-describedby={error ? errorId : undefined} className="space-y-1.5">
      <span id={labelId} className="text-sm font-medium leading-none">{label}</span>
      <RestrictedNote what={what} className="rounded-md border border-dashed border-border px-3 py-2" />
      {error ? <p id={errorId} className="text-xs font-medium text-danger">{error}</p> : null}
    </div>
  );
}
