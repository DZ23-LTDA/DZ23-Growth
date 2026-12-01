import { useEffect, useState } from "react";
import { Search, Loader2 } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { useCnpjLookup, type CnpjLookupStatus } from "@/services/hooks/useCnpjLookup";
import type { CnpjLookupResult } from "@/types/publicApis";
// F1-A3: a mesma regra de CNPJ (numérico e alfanumérico) que o backend usa.
import { formatCnpj, normalizeCnpj } from "../../../backend/shared/src/cnpj";

interface Props {
  id?: string;
  value?: string;
  onChange?: (cnpj: string) => void;
  onResolved?: (data: CnpjLookupResult) => void;
  /** F1-FIX3 item 9: andamento da consulta, para a tela mostrar (não só o aviso que some). */
  onStatusChange?: (status: CnpjLookupStatus, error?: Error) => void;
  placeholder?: string;
  disabled?: boolean;
}

export function CnpjLookupField({ id, value = "", onChange, onResolved, onStatusChange, placeholder = "00.000.000/0000-00", disabled }: Props) {
  const [local, setLocal] = useState(value);
  const lookup = useCnpjLookup((d) => onResolved?.(d), { onStatusChange });
  const normalized = normalizeCnpj(local);

  useEffect(() => setLocal(value), [value]);

  function trigger() {
    if (!normalized || lookup.isPending) return;
    lookup.mutate(normalized);
  }

  function formatWhenValid() {
    if (!normalized) return;
    const formatted = formatCnpj(normalized);
    if (formatted === local) return;
    setLocal(formatted);
    onChange?.(formatted);
  }

  return (
    <div className="flex gap-2">
      <Input
        id={id}
        inputMode="text"
        autoCapitalize="characters"
        autoComplete="off"
        spellCheck={false}
        value={local}
        placeholder={placeholder}
        disabled={disabled || lookup.isPending}
        onChange={(e) => {
          setLocal(e.target.value);
          onChange?.(e.target.value);
        }}
        onBlur={formatWhenValid}
        onKeyDown={(e) => {
          // Só segura o Enter quando há um CNPJ válido para consultar; senão o formulário segue normal.
          if (e.key !== "Enter" || !normalized) return;
          e.preventDefault();
          trigger();
        }}
      />
      <Button
        type="button"
        variant="secondary"
        aria-label="Buscar dados pelo CNPJ"
        onClick={trigger}
        disabled={disabled || lookup.isPending || !normalized}
      >
        {lookup.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
      </Button>
    </div>
  );
}
