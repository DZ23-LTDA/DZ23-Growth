import { Children, isValidElement, useId, type ReactNode } from "react";

import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

import { FieldControlContext } from "./field-context";

export interface FieldProps {
  label: ReactNode;
  /** Id do controle; sem ele o `Field` gera um. */
  id?: string;
  children: ReactNode;
  className?: string;
  labelClassName?: string;
}

/**
 * Rótulo + um controle (F1-I2). O rótulo fica ligado ao campo pelo `htmlFor`: o leitor de tela
 * anuncia o nome e clicar no rótulo foca o campo. Vale para `Input`, `Textarea` e
 * `SelectTrigger` do DS; um `Field` envolve UM controle só.
 */
export function Field({ label, id: requestedId, children, className, labelClassName }: FieldProps) {
  const generatedId = useId();
  // F1-FIX9: controle que já traz o próprio `id` não troca de id; o rótulo aponta para ele.
  const id = requestedId ?? ownChildId(children) ?? generatedId;
  return (
    <div className={cn("space-y-1.5", className)}>
      <Label htmlFor={id} className={labelClassName}>
        {label}
      </Label>
      <FieldControlContext.Provider value={id}>{children}</FieldControlContext.Provider>
    </div>
  );
}

/** `id` do controle filho, quando ele já traz um (o `Field` envolve um controle só). */
function ownChildId(children: ReactNode): string | undefined {
  const only = Children.toArray(children).find(isValidElement) as { props?: { id?: unknown } } | undefined;
  const childId = only?.props?.id;
  return typeof childId === "string" && childId.length > 0 ? childId : undefined;
}
