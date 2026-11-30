export interface RouteInteractionControl {
  visible: boolean;
  disabled: boolean;
  insideForm: boolean;
  tagName: string;
  type: string;
  role: string;
  ariaControls: string | null;
  ariaSelected: string | null;
  ariaExpanded: string | null;
}

export type SafeInteractionDecision =
  | { allowed: true; kind: "TAB_SELECTION" | "DISCLOSURE_TOGGLE"; observableProof: string }
  | { allowed: false; classification: "ACTION_ENABLED_UNVERIFIED"; reason: string };

export const SAFE_INTERACTION_KINDS: Readonly<{
  TAB_SELECTION: "TAB_SELECTION";
  DISCLOSURE_TOGGLE: "DISCLOSURE_TOGGLE";
}>;

export function decideSafeInteraction(control: RouteInteractionControl): SafeInteractionDecision;
export function observableInteractionStateChanged(
  before: { declared: string | null; targetVisible: boolean } | null,
  after: { declared: string | null; targetVisible: boolean } | null,
  kind: string,
): boolean;
