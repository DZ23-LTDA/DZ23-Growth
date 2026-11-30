import { GripVertical } from "lucide-react";
import { cn } from "@/lib/utils";
import type { HTMLAttributes } from "react";

export function WorkspaceDragHandle({ className, ...rest }: HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      {...rest}
      className={cn(
        "cursor-grab text-muted-foreground/60 hover:text-muted-foreground active:cursor-grabbing",
        className,
      )}
      aria-label="Reordenar"
    >
      <GripVertical className="h-3.5 w-3.5" />
    </span>
  );
}
