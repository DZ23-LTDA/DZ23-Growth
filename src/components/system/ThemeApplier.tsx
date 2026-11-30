import { useEffect } from "react";
import { usePreferencesStore } from "@/stores/preferencesStore";
import { useSettingsStore } from "@/stores/settingsStore";

const densityScale: Record<string, string> = {
  compact: "0.875",
  normal: "1",
  comfortable: "1.125",
};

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

  useEffect(() => {
    const root = document.documentElement;
    if (primaryColor) {
      root.style.setProperty("--primary", primaryColor);
      root.style.setProperty("--ring", primaryColor);
      root.style.setProperty("--sidebar-primary", primaryColor);
      root.style.setProperty("--sidebar-ring", primaryColor);
    }
  }, [primaryColor]);

  return null;
}
