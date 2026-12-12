import { cn } from "@/lib/utils";

interface ProviderLogoProps {
  providerId: string;
  providerName: string;
  initials: string;
  className?: string;
}

/**
 * Marca visual do provedor na lista de Integrações: as iniciais, em local. FIX-O15 (2d): antes buscava o logotipo em um CDN de fora
 * pelo navegador de quem usa o sistema; agora nada sai do app. `providerId` fica na assinatura para quando houver ativo próprio
 * em `public/` (um logotipo local por provedor entraria aqui, nunca uma URL de fora).
 */
export function ProviderLogo({
  providerName,
  initials,
  className,
}: ProviderLogoProps) {
  return (
    <span
      className={cn(
        "flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-white text-primary font-semibold ring-1 ring-border/70",
        className,
      )}
    >
      <span aria-label={`Logo ${providerName}`}>{initials}</span>
    </span>
  );
}
