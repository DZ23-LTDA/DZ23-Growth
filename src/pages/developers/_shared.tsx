import { useId } from "react";
import { toast } from "sonner";
import { Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Card, CardContent } from "@/components/ui/card";



export function CopyButton({ value, label = "Copiar" }: { value: string; label?: string }) {
  return (
    <Button
      type="button" size="sm" variant="outline"
      onClick={() => { navigator.clipboard.writeText(value); toast.success("Copiado"); }}
    >
      <Copy className="mr-1.5 h-3.5 w-3.5" />{label}
    </Button>
  );
}

export function JsonViewer({ value }: { value: unknown }) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return (
    <pre className="max-h-80 overflow-auto rounded-md border bg-muted/40 p-3 text-xs">
      <code>{text}</code>
    </pre>
  );
}

export function Stat({ title, value }: { title: string; value: number | string }) {
  return (
    <Card><CardContent className="p-4">
      <div className="text-xs uppercase text-muted-foreground">{title}</div>
      <div className="mt-1 text-2xl font-semibold">{value}</div>
    </CardContent></Card>
  );
}

/** O campo recebe o `id` do rótulo (e o da ajuda, quando há) para o leitor de tela anunciar os dois. */
export function Labeled({ label, hint, children }: { label: string; hint?: React.ReactNode; children: (field: { id: string; "aria-describedby"?: string }) => React.ReactNode }) {
  const id = useId();
  const hintId = `${id}-ajuda`;
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children({ id, "aria-describedby": hint ? hintId : undefined })}
      {hint ? <div id={hintId} className="text-xs text-muted-foreground">{hint}</div> : null}
    </div>
  );
}
