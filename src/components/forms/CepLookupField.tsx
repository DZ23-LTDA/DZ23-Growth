import { useEffect, useState } from "react";
import { Search, Loader2 } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { useCepLookup } from "@/services/hooks/useCepLookup";
import { sanitizeCep } from "@/services/public-apis/cep.service";
import type { AddressLookupResult } from "@/types/publicApis";

interface Props {
  id?: string;
  value?: string;
  onChange?: (cep: string) => void;
  onResolved?: (addr: AddressLookupResult) => void;
  placeholder?: string;
  disabled?: boolean;
}

export function CepLookupField({ id, value = "", onChange, onResolved, placeholder = "00000-000", disabled }: Props) {
  const [local, setLocal] = useState(value);
  const lookup = useCepLookup((d) => onResolved?.(d));

  useEffect(() => setLocal(value), [value]);

  function trigger() {
    const cep = sanitizeCep(local);
    if (cep.length !== 8) return;
    lookup.mutate(cep);
  }

  return (
    <div className="flex gap-2">
      <Input
        id={id}
        inputMode="numeric"
        value={local}
        placeholder={placeholder}
        disabled={disabled || lookup.isPending}
        onChange={(e) => {
          setLocal(e.target.value);
          onChange?.(e.target.value);
        }}
        onBlur={() => {
          if (sanitizeCep(local).length === 8) trigger();
        }}
      />
      <Button
        type="button"
        variant="secondary"
        aria-label="Buscar endereço pelo CEP"
        onClick={trigger}
        disabled={disabled || lookup.isPending || sanitizeCep(local).length !== 8}
      >
        {lookup.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
      </Button>
    </div>
  );
}
