import { describe, expect, it } from "vitest";
import { decideSafeInteraction, observableInteractionStateChanged } from "../../scripts/lib/route-interaction-policy.mjs";

const safeTab = {
  visible: true,
  disabled: false,
  insideForm: false,
  tagName: "button",
  type: "button",
  role: "tab",
  ariaControls: "panel-details",
  ariaSelected: "false",
  ariaExpanded: null,
};

describe("production route interaction policy", () => {
  it("allows only an inactive ARIA tab with an observable controlled panel", () => {
    expect(decideSafeInteraction(safeTab)).toEqual({
      allowed: true,
      kind: "TAB_SELECTION",
      observableProof: "ARIA_SELECTED_AND_PANEL_STATE_CHANGE",
    });
  });

  it("allows a button disclosure only when its expanded state and target are declared", () => {
    expect(decideSafeInteraction({
      ...safeTab,
      role: "button",
      ariaSelected: null,
      ariaExpanded: "false",
    })).toEqual(expect.objectContaining({ allowed: true, kind: "DISCLOSURE_TOGGLE" }));
  });

  it.each([
    ["submit", { ...safeTab, type: "submit" }],
    ["inside form", { ...safeTab, insideForm: true }],
    ["link", { ...safeTab, tagName: "a", role: "link" }],
    ["generic action", { ...safeTab, role: "button", ariaSelected: null, ariaControls: null }],
    ["active tab", { ...safeTab, ariaSelected: "true" }],
    ["hidden", { ...safeTab, visible: false }],
  ])("fails closed for %s", (_name, control) => {
    expect(decideSafeInteraction(control)).toEqual(expect.objectContaining({
      allowed: false,
      classification: "ACTION_ENABLED_UNVERIFIED",
    }));
  });

  it("never verifies WORKING without the complete observable transition", () => {
    expect(observableInteractionStateChanged(
      { declared: "false", targetVisible: false },
      { declared: "true", targetVisible: true },
      "TAB_SELECTION",
    )).toBe(true);
    expect(observableInteractionStateChanged(
      { declared: "false", targetVisible: false },
      { declared: "true", targetVisible: false },
      "TAB_SELECTION",
    )).toBe(false);
    expect(observableInteractionStateChanged(null, null, "TAB_SELECTION")).toBe(false);
    expect(observableInteractionStateChanged(
      { declared: "false", targetVisible: false },
      { declared: "true", targetVisible: true },
      "UNKNOWN",
    )).toBe(false);
  });
});
