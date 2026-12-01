import { NavLink } from "react-router";
import { Menu } from "lucide-react";

import { useShellMenu } from "@/components/layout/useShellMenu";
import { cn } from "@/lib/utils";

/** Quantos atalhos do ramo cabem na barra, além do "Mais". */
export const MOBILE_SHORTCUTS = 4;

export interface MobileNavProps {
  /** Abre a gaveta com o menu completo. */
  onOpenMenu: () => void;
  menuOpen?: boolean;
}

/**
 * Barra fixa embaixo, abaixo de 768 px (F1-B4): os 4 primeiros itens do ramo que a pessoa pode
 * ver e "Mais", que abre o menu completo na gaveta. Cinco colunas iguais: cabe em 360 px sem
 * rolagem horizontal, com alvos de pelo menos 44 px de altura.
 */
export function MobileNav({ onOpenMenu, menuOpen = false }: MobileNavProps) {
  const { ordered } = useShellMenu();
  const shortcuts = ordered.slice(0, MOBILE_SHORTCUTS);

  return (
    <nav
      aria-label="Atalhos"
      className="fixed inset-x-0 bottom-0 z-30 border-t border-border bg-background/95 pb-[env(safe-area-inset-bottom)] backdrop-blur"
    >
      <ul className="grid grid-cols-5">
        {shortcuts.map(({ entry }) => {
          const Icon = entry.icon;
          return (
            <li key={entry.id} className="min-w-0">
              <NavLink
                to={entry.path}
                end={entry.path === "/dashboard"}
                className={({ isActive }) =>
                  cn(
                    "flex min-h-14 flex-col items-center justify-center gap-0.5 px-1 text-[11px] leading-tight",
                    isActive ? "font-semibold text-primary" : "text-muted-foreground hover:text-foreground",
                  )
                }
              >
                <Icon className="h-5 w-5 shrink-0" aria-hidden="true" />
                <span className="w-full truncate text-center">{entry.label}</span>
              </NavLink>
            </li>
          );
        })}
        <li className="min-w-0">
          <button
            type="button"
            onClick={onOpenMenu}
            aria-expanded={menuOpen}
            aria-haspopup="dialog"
            className="flex min-h-14 w-full flex-col items-center justify-center gap-0.5 px-1 text-[11px] leading-tight text-muted-foreground hover:text-foreground"
          >
            <Menu className="h-5 w-5 shrink-0" aria-hidden="true" />
            <span>Mais</span>
          </button>
        </li>
      </ul>
    </nav>
  );
}
