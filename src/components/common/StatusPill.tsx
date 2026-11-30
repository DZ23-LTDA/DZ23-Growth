import { cn } from "@/lib/utils";

const styles: Record<string, string> = {
  Ativa: "border-primary/40 bg-primary/10 text-primary",
  Rascunho: "border-accent/40 bg-accent/10 text-accent",
  Pausada: "border-muted bg-muted text-muted-foreground",
  Pago: "border-primary/40 bg-primary/10 text-primary",
  Pendente: "border-accent/40 bg-accent/10 text-accent",
  Atrasado: "border-destructive/40 bg-destructive/10 text-destructive",
  Alta: "border-destructive/40 bg-destructive/10 text-destructive",
  Média: "border-accent/40 bg-accent/10 text-accent",
  Baixa: "border-primary/40 bg-primary/10 text-primary",
};

export function StatusPill({ value, className }: { value: string; className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-md border px-2.5 py-1 text-xs font-medium",
        styles[value] ?? "border-border bg-secondary text-secondary-foreground",
        className,
      )}
    >
      {value}
    </span>
  );
}