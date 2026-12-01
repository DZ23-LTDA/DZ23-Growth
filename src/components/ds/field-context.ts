import { createContext, useContext } from "react";

/**
 * Id do controle de um `Field` do design system (F1-I2, WCAG 1.3.1 / 4.1.2).
 *
 * `Input`, `Textarea` e `SelectTrigger` leem este contexto e usam o id quando ninguém passou um:
 * assim o `<label htmlFor>` do `Field` nomeia o campo sem cada formulário inventar ids.
 * Fora de um `Field` o valor é `undefined` e nada muda.
 */
export const FieldControlContext = createContext<string | undefined>(undefined);

export function useFieldControlId(): string | undefined {
  return useContext(FieldControlContext);
}
