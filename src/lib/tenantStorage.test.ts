import { describe, expect, it } from "vitest";
import { create } from "zustand";
import { persist } from "zustand/middleware";

import {
  getActiveTenantId,
  registerTenantStore,
  setActiveTenantId,
  switchTenantStores,
  tenantStorage,
} from "./tenantStorage";

interface ProbeState {
  items: string[];
}

function persisted(name: string, tenantId: string, items: string[]) {
  localStorage.setItem(`${name}::${tenantId}`, JSON.stringify({ state: { items }, version: 0 }));
}

function readPersisted(name: string, tenantId: string): string[] | null {
  const raw = localStorage.getItem(`${name}::${tenantId}`);
  return raw ? (JSON.parse(raw) as { state: ProbeState }).state.items : null;
}

/** Cria a store como as stores do app: persist com `tenantStorage` e registro logo depois. */
function createTenantStore(name: string) {
  const store = create<ProbeState>()(
    persist(() => ({ items: [] as string[] }), { name, storage: tenantStorage }),
  );
  registerTenantStore(store);
  return store;
}

describe("tenantStorage — troca de empresa (F1-E2)", () => {
  it("o que a empresa A tinha na store não aparece na empresa B (store hidratada antes do registro)", async () => {
    setActiveTenantId("empresa-a");
    persisted("e2_probe_um", "empresa-a", ["Rascunho da A"]);
    const store = createTenantStore("e2_probe_um");
    // A hidratação do persist é síncrona com localStorage: a store já nasce com os dados da A.
    expect(store.getState().items).toEqual(["Rascunho da A"]);

    await switchTenantStores("empresa-b");

    expect(getActiveTenantId()).toBe("empresa-b");
    expect(store.getState().items).toEqual([]);
    // E nada da A é gravado na chave da B.
    expect(readPersisted("e2_probe_um", "empresa-b") ?? []).not.toContain("Rascunho da A");
  });

  it("os dados que a empresa B já tinha salvos sobrevivem à troca", async () => {
    setActiveTenantId("empresa-a");
    persisted("e2_probe_dois", "empresa-a", ["Rascunho da A"]);
    persisted("e2_probe_dois", "empresa-b", ["Rascunho da B"]);
    const store = createTenantStore("e2_probe_dois");

    await switchTenantStores("empresa-b");

    expect(store.getState().items).toEqual(["Rascunho da B"]);
    expect(readPersisted("e2_probe_dois", "empresa-b")).toEqual(["Rascunho da B"]);
    // A volta para a A também recupera o que era da A.
    await switchTenantStores("empresa-a");
    expect(store.getState().items).toEqual(["Rascunho da A"]);
  });
});

describe("tenantStorage — gravação suspensa até o rehydrate terminar (F1-FIX5)", () => {
  it("gravação feita enquanto a empresa nova ainda hidrata não sobrescreve o que ela tinha salvo", async () => {
    setActiveTenantId("empresa-a");
    persisted("fix5_probe", "empresa-a", ["Rascunho da A"]);
    persisted("fix5_probe", "empresa-b", ["Rascunho da B"]);
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => { release = resolve; });
    let gated = false;
    let reachedGate: () => void = () => {};
    const atGate = new Promise<void>((resolve) => { reachedGate = resolve; });
    const gate = () => {
      if (!gated) return Promise.resolve();
      reachedGate();
      return released;
    };
    const store = create<ProbeState>()(
      persist(() => ({ items: [] as string[] }), {
        name: "fix5_probe",
        storage: {
          getItem: async (name) => {
            await gate();
            return tenantStorage.getItem(name);
          },
          setItem: (name, value) => tenantStorage.setItem(name, value),
          removeItem: (name) => tenantStorage.removeItem(name),
        },
      }),
    );
    await store.persist.rehydrate();
    registerTenantStore(store);

    gated = true;
    const switching = switchTenantStores("empresa-b");
    await atGate;
    // Algo na tela grava enquanto a B ainda não terminou de hidratar (ex.: efeito com o estado inicial).
    store.setState({ items: ["estado inicial gravado por engano"] });
    release();
    await switching;

    expect(readPersisted("fix5_probe", "empresa-b")).toEqual(["Rascunho da B"]);
    expect(store.getState().items).toEqual(["Rascunho da B"]);
  });
});
