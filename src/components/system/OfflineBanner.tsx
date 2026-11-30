import { WifiOff } from "lucide-react";
import { useOnlineStatus } from "@/hooks/useOnlineStatus";
import { cn } from "@/lib/utils";

/** Slim persistent banner shown at the top of the shell when the device loses connectivity. */
export function OfflineBanner({ className }: { className?: string }) {
  const online = useOnlineStatus();
  if (online) return null;

  return (
    <div
      role="status"
      aria-live="assertive"
      className={cn(
        "flex items-center justify-center gap-2 border-b border-amber-200 bg-amber-50 px-4 py-1.5 text-xs font-medium text-amber-700",
        className,
      )}
    >
      <WifiOff className="h-3.5 w-3.5" />
      <span>Você está offline — as alterações serão sincronizadas quando a conexão voltar.</span>
    </div>
  );
}
