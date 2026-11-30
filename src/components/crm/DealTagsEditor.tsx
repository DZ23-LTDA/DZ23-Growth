import { useState } from "react";
import { Plus, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useUpdateDeal } from "@/services/hooks/usePipeline";

interface Props {
  dealId: string;
  tags?: string[];
}

export function DealTagsEditor({ dealId, tags = [] }: Props) {
  const updateDeal = useUpdateDeal();
  const [value, setValue] = useState("");

  function commit() {
    const t = value.trim();
    if (!t) return;
    updateDeal.mutate({ id: dealId, patch: { tags: Array.from(new Set([...tags, t])) } });
    setValue("");
  }

  function removeTag(tag: string) {
    updateDeal.mutate({ id: dealId, patch: { tags: tags.filter((t) => t !== tag) } });
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-1.5">
        {tags.length === 0 ? (
          <p className="text-xs text-muted-foreground">Sem etiquetas.</p>
        ) : (
          tags.map((t) => (
            <Badge key={t} variant="secondary" className="gap-1 pr-1">
              {t}
              <button
                type="button"
                onClick={() => removeTag(t)}
                className="rounded-full p-0.5 hover:bg-muted"
                aria-label={`Remover ${t}`}
              >
                <X className="h-3 w-3" />
              </button>
            </Badge>
          ))
        )}
      </div>
      <div className="flex gap-1">
        <Input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commit();
            }
          }}
          placeholder="Nova etiqueta..."
          className="h-8 text-sm"
        />
        <Button size="sm" variant="outline" aria-label="Adicionar etiqueta" onClick={commit} disabled={!value.trim()}>
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}
