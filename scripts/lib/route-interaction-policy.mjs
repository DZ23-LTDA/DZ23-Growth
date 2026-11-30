export const SAFE_INTERACTION_KINDS = Object.freeze({
  TAB_SELECTION: "TAB_SELECTION",
  DISCLOSURE_TOGGLE: "DISCLOSURE_TOGGLE",
});

export function decideSafeInteraction(control) {
  if (!control || control.visible !== true) return denied("CONTROL_NOT_VISIBLE");
  if (control.disabled === true) return denied("CONTROL_DISABLED");
  if (control.insideForm === true) return denied("CONTROL_INSIDE_FORM");
  if (control.tagName !== "button") return denied("ONLY_BUTTON_CONTROLS_ALLOWED");
  if (control.type !== "button") return denied("EXPLICIT_BUTTON_TYPE_REQUIRED");

  if (control.role === "tab") {
    if (!control.ariaControls) return denied("TAB_WITHOUT_CONTROLLED_PANEL");
    if (control.ariaSelected !== "false") return denied("ONLY_INACTIVE_TABS_ARE_EXERCISED");
    return allowed(SAFE_INTERACTION_KINDS.TAB_SELECTION, "ARIA_SELECTED_AND_PANEL_STATE_CHANGE");
  }

  if (control.role === "button" && ["true", "false"].includes(control.ariaExpanded)) {
    if (!control.ariaControls) return denied("DISCLOSURE_WITHOUT_CONTROLLED_REGION");
    return allowed(SAFE_INTERACTION_KINDS.DISCLOSURE_TOGGLE, "ARIA_EXPANDED_AND_REGION_STATE_CHANGE");
  }

  return denied("CONTROL_KIND_NOT_ALLOWLISTED");
}

export function observableInteractionStateChanged(before, after, kind) {
  if (!before || !after) return false;
  if (kind === SAFE_INTERACTION_KINDS.TAB_SELECTION) {
    return before.declared === "false" && after.declared === "true" && after.targetVisible === true;
  }
  if (kind === SAFE_INTERACTION_KINDS.DISCLOSURE_TOGGLE) {
    return before.declared !== after.declared && before.targetVisible !== after.targetVisible;
  }
  return false;
}

function allowed(kind, observableProof) {
  return { allowed: true, kind, observableProof };
}

function denied(reason) {
  return { allowed: false, classification: "ACTION_ENABLED_UNVERIFIED", reason };
}
