/**
 * SofiaMascot is the backwards-compatible wrapper used across the app.
 *
 * Rendering is delegated to SofiaVisual, the single manifest-backed mascot
 * renderer. New pages may import SofiaVisual directly; this component preserves
 * the old variant/state/size contract without keeping a second asset system.
 */
import { cn } from "@/lib/utils";
import {
  SofiaVisual,
  type SofiaVisualSize,
} from "./SofiaVisual";
import type { SofiaState as SofiaAssetState } from "./sofiaAssets";

export type SofiaVariant =
  | "full"
  | "bust"
  | "icon"
  | "floating"
  | "empty"
  | "assistant-panel";

export type SofiaState =
  | "idle"
  | "happy"
  | "thinking"
  | "talking"
  | "success"
  | "warning"
  | "error"
  | "loading"
  | "offline";

export type SofiaSize = "sm" | "md" | "lg" | "xl";

interface Props {
  variant?: SofiaVariant;
  state?: SofiaState;
  size?: SofiaSize;
  animated?: boolean;
  /** @deprecated no-op. Use page-level callouts instead of mascot-owned bubbles. */
  showLightbulb?: boolean;
  /** @deprecated no-op. Use a Tooltip/Toast instead. */
  showSpeechBubble?: boolean;
  /** @deprecated no-op. Use a Tooltip/Toast instead. */
  speechText?: string;
  className?: string;
  "aria-label"?: string;
}

const SIZE_MAP: Record<SofiaSize, SofiaVisualSize> = {
  sm: "sm",
  md: "md",
  lg: "lg",
  xl: "hero",
};

const STATE_MAP: Record<SofiaState, SofiaAssetState> = {
  idle: "happy",
  happy: "happy",
  thinking: "thinking",
  talking: "typing",
  success: "done",
  warning: "alerting",
  error: "surprised",
  loading: "processing",
  offline: "offline",
};

export function SofiaMascot({
  variant = "full",
  state = "idle",
  size = "md",
  animated = false,
  className,
  "aria-label": ariaLabel,
}: Props) {
  const assetState = STATE_MAP[state];
  const visualSize = SIZE_MAP[size];
  const motion = animated ? (variant === "floating" ? "float" : "breath") : "none";

  return (
    <span
      className={cn(
        "relative inline-flex items-center justify-center overflow-visible",
        state === "offline" && "grayscale",
        className,
      )}
    >
      <SofiaVisual
        state={assetState}
        size={variant === "icon" || variant === "floating" ? "sm" : visualSize}
        motion={motion}
        priority={variant === "full" && size === "xl" ? "eager" : "auto"}
        alt={ariaLabel}
      />
      {variant !== "full" ? (
        <span
          className={cn(
            "absolute right-0 top-0 h-2.5 w-2.5 rounded-full ring-2 ring-white",
            state === "offline"
              ? "bg-muted-foreground"
              : state === "warning" || state === "error"
                ? "bg-amber-500"
                : "bg-emerald-500",
          )}
          aria-hidden
        />
      ) : null}
    </span>
  );
}

export default SofiaMascot;
