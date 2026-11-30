import { ServerCrash, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { StateShell } from "./StateShell";

interface Props {
  title?: string;
  description?: string;
  onRetry?: () => void;
}

export function ServerErrorState({
  title = "Não conseguimos carregar esta parte agora",
  description = "Aguarde um instante e tente novamente. Se continuar acontecendo, fale com o suporte e informe qual tela você estava usando.",
  onRetry,
}: Props) {
  return (
    <StateShell
      icon={ServerCrash}
      tone="danger"
      title={title}
      description={description}
      action={
        onRetry ? (
          <Button size="sm" onClick={onRetry}>
            <RotateCcw className="mr-1.5 h-3.5 w-3.5" /> Tentar novamente
          </Button>
        ) : undefined
      }
    />
  );
}
