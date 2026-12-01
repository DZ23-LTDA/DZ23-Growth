import { afterEach, describe, expect, it } from "vitest";

import { usePreferencesStore } from "./preferencesStore";

/*
 * F1-FIX7 item 8: a preferência antiga `showShortcuts` virou `singleKeyShortcuts` (F1-G3). Quem
 * tinha desligado os atalhos não pode voltar a tê-los ligados só porque o nome mudou.
 */
const KEY = "sofia_os_preferences";

afterEach(() => {
  localStorage.removeItem(KEY);
  usePreferencesStore.getState().reset();
});

describe("preferencesStore: migração de showShortcuts", () => {
  it("showShortcuts=false salvo vira singleKeyShortcuts=false e o nome antigo some", async () => {
    localStorage.setItem(KEY, JSON.stringify({ state: { dateFormat: "dd/MM/yyyy", showShortcuts: false, density: "compact" }, version: 0 }));
    await usePreferencesStore.persist.rehydrate();
    const state = usePreferencesStore.getState() as unknown as Record<string, unknown>;
    expect(state.singleKeyShortcuts).toBe(false);
    expect(state.density).toBe("compact");
    expect("showShortcuts" in state).toBe(false);
  });

  it("showShortcuts=true salvo mantém os atalhos ligados", async () => {
    localStorage.setItem(KEY, JSON.stringify({ state: { showShortcuts: true }, version: 0 }));
    await usePreferencesStore.persist.rehydrate();
    expect(usePreferencesStore.getState().singleKeyShortcuts).toBe(true);
  });

  it("quem já salvou singleKeyShortcuts não é afetado", async () => {
    localStorage.setItem(KEY, JSON.stringify({ state: { singleKeyShortcuts: false }, version: 0 }));
    await usePreferencesStore.persist.rehydrate();
    expect(usePreferencesStore.getState().singleKeyShortcuts).toBe(false);
  });
});
