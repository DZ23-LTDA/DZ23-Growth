import { QueryClient, QueryClientContext, useMutation, useQuery } from "@tanstack/react-query";
import { useCallback, useContext, useEffect, useMemo, useRef } from "react";
import { toast } from "sonner";

import { MODULE_REGISTRY } from "@/app/modules/registry";
import type { ModuleId } from "@/app/modules/types";
import { useAccess } from "@/features/access/useAccess";
import { useTenant } from "@/hooks/useTenant";
import { CompanySettingsApiClient, type CompanySettingsDto } from "@/services/company-settings.service";

/**
 * Itens fixados no menu principal pela empresa (decisão da dona, 08/12/2026).
 *
 * A escolha vale por EMPRESA e mora no servidor (`menuPinned` em `GET/PATCH /api/companies/:id/settings`, F3-FIX10):
 * vale em todos os aparelhos e para todas as pessoas. Gravar exige `settings.edit`. Até a FIX-TELAS2 a escolha ficava
 * no `localStorage`; a primeira visita de quem pode editar leva o que estava lá para o servidor e apaga a chave local.
 */

/** Chave antiga (só do navegador). Usada apenas na migração única. */
export const LEGACY_PINS_KEY_PREFIX = "dz23.menu.pins.v1:";
const KNOWN_IDS: ReadonlySet<string> = new Set(MODULE_REGISTRY.map((entry) => entry.id));

export const MENU_EDIT_HINT = "Só quem edita as configurações da empresa fixa itens no menu.";
const SAVE_ERROR = "Não deu para fixar agora";

/** Mesma chave que o resto do app usa para as configurações da empresa (ramo, fiscal…): um cache só. */
const settingsKey = (companyId: string) => ["company-settings", companyId] as const;

/** Descarta lixo, repetidos e ids que o registro do front não conhece. */
export function parsePins(value: unknown): ModuleId[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const item of value) if (typeof item === "string" && KNOWN_IDS.has(item)) seen.add(item);
  return [...seen] as ModuleId[];
}

function readLegacy(companyId: string): ModuleId[] {
  try {
    const raw = localStorage.getItem(`${LEGACY_PINS_KEY_PREFIX}${companyId}`);
    return raw ? parsePins(JSON.parse(raw) as unknown) : [];
  } catch {
    return [];
  }
}

function dropLegacy(companyId: string): void {
  try {
    localStorage.removeItem(`${LEGACY_PINS_KEY_PREFIX}${companyId}`);
  } catch {
    // sem armazenamento: nada a apagar
  }
}

/** Cliente de reserva para telas montadas fora do provedor (testes isolados): nunca busca nada (`enabled: false`). */
const FALLBACK_CLIENT = new QueryClient();

export interface MenuPins {
  pinned: ReadonlySet<ModuleId>;
  pin: (id: ModuleId) => void;
  unpin: (id: ModuleId) => void;
  /** `settings.edit`: sem ele o servidor responde 403 e o alfinete fica desabilitado. */
  canEdit: boolean;
  /** Dica para o alfinete desabilitado (`undefined` quando pode editar). */
  editHint: string | undefined;
}

/** Fixados da empresa atual, com ações de fixar e desafixar (otimista; volta atrás se o servidor recusar). */
export function useMenuPins(): MenuPins {
  const { tenant } = useTenant();
  const companyId = tenant?.company?.id ?? "";
  const { can } = useAccess();
  const canEdit = can("settings", "edit");
  const providedClient = useContext(QueryClientContext);
  const client = providedClient ?? FALLBACK_CLIENT;

  const settings = useQuery(
    {
      queryKey: settingsKey(companyId),
      queryFn: () => CompanySettingsApiClient.get(companyId),
      enabled: Boolean(companyId && providedClient),
      retry: false,
      staleTime: 5 * 60_000,
    },
    client,
  );
  const serverPins = settings.data?.menuPinned;
  const pinned = useMemo(() => new Set(parsePins(serverPins)), [serverPins]);

  const save = useMutation(
    {
      mutationFn: (variables: { companyId: string; ids: ModuleId[] }) =>
        CompanySettingsApiClient.update(variables.companyId, { menuPinned: variables.ids }),
      onMutate: async ({ companyId: id, ids }) => {
        await client.cancelQueries({ queryKey: settingsKey(id) });
        const previous = client.getQueryData<CompanySettingsDto>(settingsKey(id));
        client.setQueryData<CompanySettingsDto | undefined>(settingsKey(id), (old) => (old ? { ...old, menuPinned: ids } : old));
        return { previous };
      },
      onError: (_error, { companyId: id, ids }, context) => {
        const now = client.getQueryData<CompanySettingsDto>(settingsKey(id))?.menuPinned ?? [];
        const stillMine = now.length === ids.length && now.every((value, index) => value === ids[index]);
        // Se outra escolha já veio por cima, não desfaz por cima dela: relê do servidor.
        if (stillMine && context?.previous) client.setQueryData(settingsKey(id), context.previous);
        else void client.invalidateQueries({ queryKey: settingsKey(id) });
        toast.error(SAVE_ERROR);
      },
      onSuccess: (saved, { companyId: id, ids }) => {
        client.setQueryData<CompanySettingsDto | undefined>(settingsKey(id), (old) =>
          old ? { ...old, ...(saved ?? {}), menuPinned: Array.isArray(saved?.menuPinned) ? saved.menuPinned : ids } : old,
        );
      },
    },
    client,
  );

  const current = useCallback(
    (): ModuleId[] => parsePins(client.getQueryData<CompanySettingsDto>(settingsKey(companyId))?.menuPinned),
    [client, companyId],
  );
  const write = useCallback(
    (ids: ModuleId[]) => {
      if (!companyId) return;
      if (!canEdit) {
        toast.message(MENU_EDIT_HINT);
        return;
      }
      save.mutate({ companyId, ids });
    },
    [canEdit, companyId, save],
  );
  const pin = useCallback((id: ModuleId) => write([...new Set([...current(), id])]), [current, write]);
  const unpin = useCallback((id: ModuleId) => write(current().filter((item) => item !== id)), [current, write]);

  // Migração única: o que a empresa fixou neste navegador antes da FIX-TELAS2 vai para o servidor.
  const migrated = useRef<string | null>(null);
  const { mutate: migrate } = save;
  useEffect(() => {
    if (!companyId || !settings.isSuccess || !canEdit || migrated.current === companyId) return;
    const legacy = readLegacy(companyId);
    migrated.current = companyId;
    if (legacy.length === 0) {
      dropLegacy(companyId);
      return;
    }
    if (parsePins(serverPins).length > 0) {
      // O servidor já tem a escolha da empresa e vence; a cópia velha do navegador não serve mais.
      dropLegacy(companyId);
      return;
    }
    migrate({ companyId, ids: legacy }, { onSuccess: () => dropLegacy(companyId) });
  }, [canEdit, companyId, migrate, serverPins, settings.isSuccess]);

  return { pinned, pin, unpin, canEdit, editHint: canEdit ? undefined : MENU_EDIT_HINT };
}
