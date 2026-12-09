import { useCallback, useMemo, useSyncExternalStore } from "react";

import { MODULE_REGISTRY } from "@/app/modules/registry";
import type { ModuleId } from "@/app/modules/types";
import { useTenant } from "@/hooks/useTenant";

/**
 * Itens fixados no menu principal pela empresa (decisão da dona, 08/12/2026).
 *
 * PENDÊNCIA DE BACKEND (ver evidencias/F03/MENU-RAMO/juncoes.md): a preferência vale por empresa, mas
 * hoje mora no localStorage deste navegador (chave por empresa). Para valer em todos os aparelhos e
 * pessoas da empresa, o servidor precisa guardar `menuPinned: ModuleId[]` nas configurações da empresa.
 * Trocar o armazenamento exige mexer só em `readPins`/`writePins` e no `subscribe`.
 */

const KEY_PREFIX = "dz23.menu.pins.v1:";
const KNOWN_IDS: ReadonlySet<string> = new Set(MODULE_REGISTRY.map((entry) => entry.id));

export function pinsStorageKey(companyId: string): string {
  return `${KEY_PREFIX}${companyId}`;
}

/** Lê o texto guardado: descarta lixo, repetidos e ids que o registro não conhece. */
export function parsePins(raw: string | null): ModuleId[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    for (const item of value) if (typeof item === "string" && KNOWN_IDS.has(item)) seen.add(item);
    return [...seen] as ModuleId[];
  } catch {
    return [];
  }
}

function readRaw(companyId: string): string | null {
  try {
    return localStorage.getItem(pinsStorageKey(companyId));
  } catch {
    return null;
  }
}

export function readPins(companyId: string): ModuleId[] {
  return parsePins(readRaw(companyId));
}

const listeners = new Set<() => void>();
/** Sem armazenamento (modo privado): a escolha vale só nesta aba, guardada aqui. */
const memory = new Map<string, string>();

export function writePins(companyId: string, pins: readonly ModuleId[]): void {
  const raw = JSON.stringify([...new Set(pins)]);
  try {
    localStorage.setItem(pinsStorageKey(companyId), raw);
    memory.delete(companyId);
  } catch {
    memory.set(companyId, raw);
  }
  for (const listener of listeners) listener();
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(KEY_PREFIX)) onChange();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(onChange);
    window.removeEventListener("storage", onStorage);
  };
}

export interface MenuPins {
  pinned: ReadonlySet<ModuleId>;
  pin: (id: ModuleId) => void;
  unpin: (id: ModuleId) => void;
}

/** Fixados da empresa atual, com ações de fixar e desafixar. */
export function useMenuPins(): MenuPins {
  const { tenant } = useTenant();
  const companyId = tenant?.company?.id ?? "";
  const raw = useSyncExternalStore(
    subscribe,
    () => memory.get(companyId) ?? readRaw(companyId),
    () => null,
  );
  const pinned = useMemo(() => new Set(parsePins(raw)), [raw]);
  const pin = useCallback(
    (id: ModuleId) => {
      if (companyId) writePins(companyId, [...readPinsFrom(companyId), id]);
    },
    [companyId],
  );
  const unpin = useCallback(
    (id: ModuleId) => {
      if (companyId) writePins(companyId, readPinsFrom(companyId).filter((item) => item !== id));
    },
    [companyId],
  );
  return { pinned, pin, unpin };
}

function readPinsFrom(companyId: string): ModuleId[] {
  return parsePins(memory.get(companyId) ?? readRaw(companyId));
}
