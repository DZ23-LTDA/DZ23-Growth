import { LogIn, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { IntegrationProvider } from "@/types/integrations";

interface Props {
  provider: IntegrationProvider;
  loading?: boolean;
  disabled?: boolean;
  label?: string;
  onClick: () => void;
  className?: string;
}

export function ConnectOAuthButton({ provider, loading, disabled, label, onClick, className }: Props) {
  return (
    <Button onClick={onClick} disabled={loading || disabled} className={className}>
      {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <LogIn className="h-4 w-4" />}
      {label ?? `Conectar com ${provider.name}`}
    </Button>
  );
}
