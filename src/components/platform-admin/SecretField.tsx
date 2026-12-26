import { Eye, EyeOff, ShieldAlert } from "lucide-react";
import { useCompanyZone } from "@/contexts/company-zone";
import { formatInstant } from "@/lib/instante";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { neverCopyRealSecret } from "@/features/platform-admin/masking";

interface Props {
  maskedValue: string;
  lastRotatedAt?: string;
  onRotate?: () => void;
}

export function SecretField({ maskedValue, lastRotatedAt, onRotate }: Props) {
  const companyZone = useCompanyZone();
  return (
    <div className="space-y-2 rounded-md border border-dashed border-amber-300 bg-amber-50/50 p-3">
      <div className="flex items-center gap-2 text-xs text-amber-800">
        <ShieldAlert className="h-3.5 w-3.5" />
        O valor secreto NUNCA é exibido novamente após criado.
      </div>
      <div className="flex items-center gap-2">
        <EyeOff className="h-4 w-4 text-muted-foreground" />
        <code className="rounded bg-background px-2 py-1 text-xs">{maskedValue}</code>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-7 text-xs"
          onClick={() => {
            try {
              neverCopyRealSecret();
            } catch {
              toast.error("Secrets reais não são expostos aqui.");
            }
          }}
        >
          <Eye className="mr-1 h-3.5 w-3.5" /> Copiar
        </Button>
      </div>
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span>Última rotação: {lastRotatedAt ? formatInstant(lastRotatedAt, companyZone, "completo") : "—"}</span>
        {onRotate ? (
          <Button size="sm" variant="secondary" onClick={onRotate} className="h-7 text-xs">
            Ver instruções
          </Button>
        ) : null}
      </div>
    </div>
  );
}
