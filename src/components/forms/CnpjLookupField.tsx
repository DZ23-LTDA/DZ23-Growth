import { useEffect, useState } from "react";
import { Search, Loader2 } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { useCnpjLookup } from "@/services/hooks/useCnpjLookup";
import { sanitizeCnpj } from "@/services/public-apis/cnpj.service";
import type { CnpjLookupResult } from "@/types/publicApis";

interface Props {
  id?: string;
  value?: string;
  onChange?: (cnpj: string) => void;
  onResolved?: (data: CnpjLookupResult) => void;
  placeholder?: string;
  disabled?: boolean;
}

export function CnpjLookupField({ id, value = "", onChange, onResolved, placeholder = "00.000.000/0000-00", disabled }: Props) {
  const [local, setLocal] = useState(value);
  const lookup = useCnpjLookup((d) => onResolved?.(d));

  useEffect(() => setLocal(value), [value]);

  function trigger() {
    const cnpj = sanitizeCnpj(local);
    if (cnpj.length !== 14) return;
    lookup.mutate(cnpj);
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
      />
      <Button
        type="button"
        variant="secondary"
        aria-label="Buscar dados pelo CNPJ"
        onClick={trigger}
        disabled={disabled || lookup.isPending || sanitizeCnpj(local).length !== 14}
      >
        {lookup.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
      </Button>
    </div>
  );
}
