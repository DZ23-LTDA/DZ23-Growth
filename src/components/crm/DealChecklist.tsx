import { useState } from "react";
import { Check, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";
import { useUpdateDeal } from "@/services/hooks/usePipeline";
import type { DealChecklistItem } from "@/types/domain";

interface Props {
  dealId: string;
  items?: DealChecklistItem[];
}

export function DealChecklist({ dealId, items = [] }: Props) {
  const updateDeal = useUpdateDeal();
  const [text, setText] = useState("");
  const done = items.filter((i) => i.done).length;

  function submit() {
    const value = text.trim();
    if (!value) return;
    updateDeal.mutate({
      id: dealId,
      patch: {
        checklist: [
          ...items,
          { id: Math.random().toString(36).slice(2, 10), text: value, done: false },
        ],
      },
    });
    setText("");
  }

  function toggleItem(itemId: string) {
    updateDeal.mutate({
      id: dealId,
      patch: { checklist: items.map((i) => (i.id === itemId ? { ...i, done: !i.done } : i)) },
    });
  }

  function removeItem(itemId: string) {
    updateDeal.mutate({ id: dealId, patch: { checklist: items.filter((i) => i.id !== itemId) } });
  }

  return (
    <div className="space-y-3">
      {items.length > 0 && (
        <p className="text-xs text-muted-foreground">
          {done}/{items.length} concluídos
        </p>
      )}
      <ul className="space-y-1.5">
        {items.map((i) => (
          <li
            key={i.id}
            className="group flex items-center gap-2 rounded-md border border-transparent px-1 py-1 hover:border-border"
          >
            <Checkbox
              checked={i.done}
              onCheckedChange={() => toggleItem(i.id)}
              aria-label={i.text}
            />
            <span
              className={cn(
                "flex-1 text-sm",
                i.done && "text-muted-foreground line-through",
              )}
            >
              {i.text}
            </span>
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6 opacity-0 group-hover:opacity-100"
              aria-label="Excluir"
              onClick={() => removeItem(i.id)}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          </li>
        ))}
      </ul>
      <div className="flex gap-1">
        <Input
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              submit();
            }
          }}
          placeholder="Adicionar item..."
          className="h-8 text-sm"
        />
        <Button size="sm" onClick={submit} disabled={!text.trim()}>
          <Plus className="h-3.5 w-3.5" />
          <Check className="sr-only" />
        </Button>
      </div>
    </div>
  );
}
