import { Link } from "react-router";
import { cn } from "@/lib/utils";
import { useSettingsStore } from "@/stores/settingsStore";

type Variant = "full" | "icon" | "horizontal";

interface AppLogoProps {
  variant?: Variant;
  size?: number;
  showSubtitle?: boolean;
  subtitle?: string;
  className?: string;
  /**
   * When set, the logo becomes a link to this route (default: "/").
   * Pass `null` to render as a static, non-clickable element.
   */
  href?: string | null;
}

// The PNG fallback is over 200 KB for a 36–44 px shell logo. Keep the
// default shell asset small; tenant-specific data URLs still take precedence.
const DEFAULT_ICON = "/assets/logo/logo-icon-128.webp";
const DEFAULT_LOGO = "/assets/logo/logo-icon-128.webp";

/**
 * Unified DZ23 logo. Reads the company brand overrides from settings.
 * Clickable by default — leva o usuário para a landing pública ("/").
 */
export function AppLogo({
  variant = "full",
  size = 36,
  showSubtitle = true,
  subtitle,
  className,
  href = "/",
}: AppLogoProps) {
  const brandName = useSettingsStore((s) => s.brandName) || "DZ23";
  const customLogo = useSettingsStore((s) => s.logoDataUrl);
  const iconSrc = customLogo || DEFAULT_ICON;
  const fullSrc = customLogo || DEFAULT_LOGO;
  const sub = subtitle ?? "Gestão da sua empresa";
  const altText = `${brandName} — ${sub}`;

  let content: React.ReactNode;

  if (variant === "icon") {
    content = (
      <img
        src={iconSrc}
        alt={altText}
        width={size}
        height={size}
        className={cn("rounded-lg object-contain", className)}
      />
    );
  } else if (variant === "horizontal") {
    content = (
      <div className={cn("flex items-center gap-3", className)}>
        <img
          src={iconSrc}
          alt={altText}
          width={size}
          height={size}
          className="rounded-lg object-contain"
        />
        <span className="text-lg font-semibold tracking-tight text-foreground">
          {brandName}
        </span>
      </div>
    );
  } else {
    content = (
      <div className={cn("flex items-center gap-3", className)}>
        <img
          src={fullSrc}
          alt={altText}
          width={size}
          height={size}
          className="rounded-lg object-contain shrink-0"
        />
        <div className="min-w-0 leading-tight">
          <p className="truncate text-sm font-semibold text-foreground">{brandName}</p>
          {/* Espaço entre marca e subtítulo: sem ele o texto visível vira "DZ23Gestão" (WCAG 2.5.3). */}
          {showSubtitle ? " " : null}
          {showSubtitle ? (
            <p className="truncate text-[11px] text-muted-foreground">{sub}</p>
          ) : null}
        </div>
      </div>
    );
  }

  if (!href) return <>{content}</>;

  // WCAG 2.5.3 (rótulo no nome): o nome do link começa pelo texto que aparece na tela.
  const visibleText = variant === "full" ? (showSubtitle ? `${brandName} ${sub}` : brandName) : variant === "horizontal" ? brandName : "";
  const linkLabel = visibleText ? `${visibleText} — Ir para a página inicial` : `${brandName} — Ir para a página inicial`;

  return (
    <Link
      to={href}
      aria-label={linkLabel}
      className="inline-flex rounded-lg outline-none transition-opacity hover:opacity-80 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
    >
      {content}
    </Link>
  );
}

export default AppLogo;
