import { WifiOff, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { StateShell } from "./StateShell";

interface Props {
  onRetry?: () => void;
  variant?: "full" | "inline";
}

export function OfflineState({ onRetry, variant = "full" }: Props) {
  return (
    <StateShell
      icon={WifiOff}
      tone="warning"
      variant={variant}
      title="Você está offline"
      description="Sem conexão com a internet. Alguns recursos podem não funcionar até o sinal voltar."
      action={
        onRetry ? (
          <Button size="sm" variant="outline" onClick={onRetry}>
            <RotateCcw className="mr-1.5 h-3.5 w-3.5" /> Tentar novamente
          </Button>
        ) : undefined
      }
    />
  );
}
