import { useMemo } from "react";
import { Plus } from "lucide-react";

import { availableNewRecordTypes } from "@/app/modules/shortcuts";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useBranchProfile } from "@/features/branch/useBranchProfile";
import { usePreferencesStore } from "@/stores/preferencesStore";

import { useNewRecordCan } from "./useNewRecordAccess";
import { useNewRecordNavigation, useShortcuts } from "./useShortcuts";

/**
 * Menu "Novo" do topo (F1-G3).
 *
 * Lista os tipos com formulário funcionando nesta fase e que a pessoa pode criar, na ordem do
 * ramo, com o atalho N + letra ao lado. Também liga os atalhos (respeitando a preferência
 * "Atalhos de uma tecla") e atende `openNewRecord` vindo de outros lugares.
 */
export function NewRecordMenu() {
  const profile = useBranchProfile();
  const can = useNewRecordCan();
  const singleKey = usePreferencesStore((state) => state.singleKeyShortcuts);
  const types = useMemo(() => availableNewRecordTypes(profile.newRecordOrder, can), [profile.newRecordOrder, can]);

  useNewRecordNavigation(types);
  useShortcuts(types, singleKey);

  if (types.length === 0) return null;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" className="shrink-0 gap-1.5 px-3">
          <Plus className="h-4 w-4" aria-hidden="true" />
          Novo
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" aria-label="Novo" className="w-60 max-w-[calc(100vw-2rem)]">
        {types.map((type) => (
          <DropdownMenuItem
            key={type.id}
            onSelect={() => type.open()}
            aria-keyshortcuts={singleKey ? type.keys.map((key) => key.toUpperCase()).join(" ") : undefined}
          >
            <span>{type.label}</span>
            {singleKey ? (
              <DropdownMenuShortcut aria-hidden="true">{type.keys.map((key) => key.toUpperCase()).join(" ")}</DropdownMenuShortcut>
            ) : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
