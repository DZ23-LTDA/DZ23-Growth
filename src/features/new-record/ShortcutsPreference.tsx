import { useId } from "react";

import { Switch } from "@/components/ui/switch";
import { usePreferencesStore } from "@/stores/preferencesStore";

/**
 * Preferência "Atalhos de uma tecla" (F1-G3, WCAG 2.1.4). Desliga a sequência N + letra do
 * "Novo registro"; Ctrl+K (paleta) continua funcionando.
 */
export function ShortcutsPreference() {
  const enabled = usePreferencesStore((state) => state.singleKeyShortcuts);
  const update = usePreferencesStore((state) => state.update);
  const labelId = useId();
  const descriptionId = useId();
  return (
    <div className="flex items-start justify-between gap-3 rounded-md border border-border bg-secondary/30 p-3">
      <div className="min-w-0 space-y-1">
        <p id={labelId} className="text-sm font-medium">Atalhos de uma tecla</p>
        <p id={descriptionId} className="text-xs text-muted-foreground">
          Aperte N e depois uma letra para abrir um cadastro novo (N C cliente, N P produto, N A tarefa…).
          Desligue se usa leitor de tela, comando de voz ou costuma apertar teclas sem querer. Ctrl+K continua abrindo a busca.
        </p>
      </div>
      <Switch
        aria-labelledby={labelId}
        aria-describedby={descriptionId}
        checked={enabled}
        onCheckedChange={(value) => update({ singleKeyShortcuts: value })}
      />
    </div>
  );
}
