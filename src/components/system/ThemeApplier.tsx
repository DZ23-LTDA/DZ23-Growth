import { useEffect, useSyncExternalStore } from "react";
import { accessibleBrandColors } from "@/design/brand-color";
import { usePreferencesStore } from "@/stores/preferencesStore";
import { useSettingsStore } from "@/stores/settingsStore";

const densityScale: Record<string, string> = {
  compact: "0.875",
  normal: "1",
  comfortable: "1.125",
};

type RootTheme = "light" | "dark";

function readRootTheme(): RootTheme {
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

function subscribeRootTheme(onChange: () => void): () => void {
  // Quem troca o tema (next-themes, preferência do sistema) mexe na classe do `html`.
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  return () => observer.disconnect();
}

/** Tema claro/escuro atual do `html`, acompanhando as trocas (F1-FIX9). */
function useRootTheme(): RootTheme {
  return useSyncExternalStore(subscribeRootTheme, readRootTheme, () => "light");
}

/**
 * Applies live preferences (density, primary color) to the document root.
 * Mounted once at the top of the provider tree.
 */
export function ThemeApplier() {
  const density = usePreferencesStore((s) => s.density);
  const primaryColor = useSettingsStore((s) => s.primaryColor);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.density = density;
    root.style.setProperty("--sofia-density", densityScale[density] ?? "1");
  }, [density]);

  const theme = useRootTheme();

  useEffect(() => {
    const root = document.documentElement;
    if (primaryColor) {
      // F1-I2: a cor da marca só entra ajustada ao tema, com texto do botão legível (AA).
      // F1-FIX9: o tema entra nas dependências; trocar claro/escuro recalcula a cor.
      const { primary, primaryForeground, primaryHover } = accessibleBrandColors(primaryColor, theme);
      root.style.setProperty("--primary", primary);
      root.style.setProperty("--primary-foreground", primaryForeground);
      root.style.setProperty("--primary-hover", primaryHover);
      root.style.setProperty("--ring", primary);
      root.style.setProperty("--sidebar-primary", primary);
      root.style.setProperty("--sidebar-primary-foreground", primaryForeground);
      root.style.setProperty("--sidebar-ring", primary);
    }
  }, [primaryColor, theme]);

  return null;
}
