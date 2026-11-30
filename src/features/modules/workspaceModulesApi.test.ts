import { describe, expect, it } from "vitest";
import {
  activeMapFromWorkspaceModules,
  defaultModuleActiveMap,
  normalizeWorkspaceModuleRecords,
  selectEffectiveModuleActiveMap,
} from "./workspaceModulesApi";

describe("workspace modules api helpers", () => {
  it("enables every v1 module by default (DEC-34)", () => {
    const active = defaultModuleActiveMap();

    expect(active.crm).toBe(true);
    expect(active.contacts).toBe(true);
    expect(active.calendar).toBe(true);
    expect(active.pos).toBe(true);
    expect(active["modulo-inexistente"]).toBeUndefined();
  });

  it("normalizes only known persisted module state records", () => {
    const records = normalizeWorkspaceModuleRecords([
      { id: "record-1", recordType: "module_state", moduleId: "calendar", enabled: true, settings: { notes: "ok" } },
      { id: "record-2", recordType: "other", moduleId: "inventory", enabled: true },
      { id: "record-3", recordType: "module_state", moduleId: "unknown", enabled: true },
      { recordType: "module_state", moduleId: "reports", enabled: true },
    ]);

    expect(records).toEqual([
      {
        id: "record-1",
        moduleId: "calendar",
        enabled: true,
        settings: { notes: "ok" },
      },
    ]);
  });

  it("applies persisted optional states without disabling core modules", () => {
    const active = activeMapFromWorkspaceModules([
      { id: "record-1", moduleId: "calendar", enabled: true, settings: {} },
      { id: "record-2", moduleId: "crm", enabled: false, settings: {} },
    ]);

    expect(active.calendar).toBe(true);
    expect(active.crm).toBe(true);
  });

  it("uses the backend map as the only authority in REST mode", () => {
    const local = { crm: true, inventory: true, pos: true };
    const workspace = { crm: true, inventory: false };

    expect(selectEffectiveModuleActiveMap(true, local, workspace)).toBe(workspace);
    expect(selectEffectiveModuleActiveMap(false, local, workspace)).toBe(local);
  });
});
