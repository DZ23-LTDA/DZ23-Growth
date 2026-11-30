import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useUpdateDeal } from "@/services/hooks/usePipeline";

interface Props {
  dealId: string;
  fields?: Record<string, string>;
}

export function DealCustomFields({ dealId, fields = {} }: Props) {
  const updateDeal = useUpdateDeal();
  const [key, setKey] = useState("");
  const [value, setValue] = useState("");
  const entries = Object.entries(fields);

  function add() {
    const k = key.trim();
    if (!k) return;
    setField(k, value);
    setKey("");
    setValue("");
  }

  function setField(fieldKey: string, fieldValue: string) {
    updateDeal.mutate({
      id: dealId,
      patch: { customFields: { ...fields, [fieldKey]: fieldValue } },
    });
  }

  function removeField(fieldKey: string) {
    const next = { ...fields };
    delete next[fieldKey];
    updateDeal.mutate({ id: dealId, patch: { customFields: next } });
  }

  return (
    <div className="space-y-3">
      {entries.length === 0 ? (
        <p className="text-xs text-muted-foreground">Nenhum campo personalizado.</p>
      ) : (
        <ul className="space-y-1.5">
          {entries.map(([k, v]) => (
            <li key={k} className="group flex items-center gap-2 text-sm">
              <span className="w-1/3 truncate text-xs font-medium text-muted-foreground">
                {k}
              </span>
              <Input
                value={v}
                onChange={(e) => setField(k, e.target.value)}
                className="h-8 flex-1 text-sm"
              />
              <Button
                size="icon"
                variant="ghost"
                className="h-7 w-7 opacity-0 group-hover:opacity-100"
                aria-label="Excluir"
                onClick={() => removeField(k)}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div className="grid grid-cols-[1fr_1fr_auto] gap-1">
        <Input
          value={key}
          onChange={(e) => setKey(e.target.value)}
          placeholder="Campo"
          className="h-8 text-sm"
        />
        <Input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
          placeholder="Valor"
          className="h-8 text-sm"
        />
        <Button size="sm" variant="outline" aria-label="Adicionar campo" onClick={add} disabled={!key.trim()}>
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}
