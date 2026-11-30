import { useState } from "react";

import { runtime } from "@/config/runtime";
import { cn } from "@/lib/utils";
import { buildProviderLogoUrl } from "./provider-logo-url";

interface ProviderLogoProps {
  providerId: string;
  providerName: string;
  initials: string;
  className?: string;
}

export function ProviderLogo({
  providerId,
  providerName,
  initials,
  className,
}: ProviderLogoProps) {
  const [failed, setFailed] = useState(false);
  const logoUrl = buildProviderLogoUrl(providerId, runtime.LOGODEV_PUBLISHABLE_KEY);

  return (
    <span
      className={cn(
        "flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-white text-primary font-semibold ring-1 ring-border/70",
        className,
      )}
    >
      {logoUrl && !failed ? (
        <img
          src={logoUrl}
          alt={`Logo ${providerName}`}
          className="h-full w-full object-contain p-1.5"
          loading="lazy"
          referrerPolicy="origin"
          onError={() => setFailed(true)}
        />
      ) : (
        <span aria-label={`Logo ${providerName}`}>{initials}</span>
      )}
    </span>
  );
}
