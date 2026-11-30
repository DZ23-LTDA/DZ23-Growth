import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";

export function ReconnectButton({ disabled, onClick, providerName }: { disabled?: boolean; onClick: () => void; providerName: string }) {
  return (
    <Button variant="secondary" disabled={disabled} onClick={onClick}>
      <RefreshCw className="h-4 w-4" /> Reconectar {providerName}
    </Button>
  );
}
