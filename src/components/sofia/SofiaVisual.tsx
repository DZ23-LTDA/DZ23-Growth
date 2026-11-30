import { useEffect, useState, type CSSProperties } from "react";
import { cn } from "@/lib/utils";
import {
  getSofiaAsset,
  getSofiaVideo,
  type SofiaState,
} from "./sofiaAssets";

export type SofiaVisualSize = "xs" | "sm" | "md" | "lg" | "xl" | "hero";
export type SofiaVisualPriority = "auto" | "eager" | "lazy";

const SIZE_PX: Record<SofiaVisualSize, number> = {
  xs: 32,
  sm: 48,
  md: 96,
  lg: 160,
  xl: 256,
  hero: 480,
};

/**
 * Pick the smallest manifest variant that is >= target * dpr (capped).
 * The srcSet still gives the browser final choice; this only picks the
 * `src` fallback for the <img>.
 */
function pickFallback(
  sources: { width: number; url: string }[],
  targetPx: number,
): string {
  const target = Math.min(1024, Math.ceil(targetPx * 2));
  const sorted = [...sources].sort((a, b) => a.width - b.width);
  return (
    sorted.find((s) => s.width >= target)?.url ??
    sorted[sorted.length - 1].url
  );
}

function buildSrcSet(sources: { width: number; url: string }[]): string {
  return sources
    .slice()
    .sort((a, b) => a.width - b.width)
    .map((s) => `${s.url} ${s.width}w`)
    .join(", ");
}

export interface SofiaVisualProps {
  /** Pose to render — mapped to a WebP asset in the manifest. */
  state: SofiaState;
  /** Preset physical size — controls layout and srcset `sizes`. */
  size?: SofiaVisualSize;
  /** Custom pixel size (overrides `size`). */
  pixelSize?: number;
  /**
   * Load priority. `auto` decides based on size (hero/xl = eager, else lazy).
   * `eager` also sets `fetchpriority="high"`.
   */
  priority?: SofiaVisualPriority;
  /** Extra classes on the wrapper. */
  className?: string;
  /** Override the default Portuguese alt text. */
  alt?: string;
  /** Optional subtle idle animation (`float`, `breath`, none). */
  motion?: "none" | "float" | "breath";
  /** Render the animated MP4 poster/video instead of a still. */
  video?: boolean;
  /** Style overrides. */
  style?: CSSProperties;
}

/**
 * Official Sofia mascot component. Renders a responsive `<picture>` (or a
 * looped `<video>` when `video` is true) backed by the optimized WebP
 * assets in `public/assets/sofia/`.
 *
 * Automatically respects `prefers-reduced-motion` — subtle idle motion is
 * disabled and the animated video falls back to its poster.
 */
export function SofiaVisual({
  state,
  size = "md",
  pixelSize,
  priority = "auto",
  className,
  alt,
  motion = "none",
  video = false,
  style,
}: SofiaVisualProps) {
  const px = pixelSize ?? SIZE_PX[size];
  const asset = getSofiaAsset(state);
  const prefersReducedMotion = useReducedMotion();
  const effectiveMotion = prefersReducedMotion ? "none" : motion;
  const effectivePriority: SofiaVisualPriority =
    priority === "auto" ? (px >= 240 ? "eager" : "lazy") : priority;

  const wrapperClass = cn(
    "relative inline-flex shrink-0 items-center justify-center",
    effectiveMotion === "float" && "sofia-motion-float",
    effectiveMotion === "breath" && "sofia-motion-breath",
    className,
  );
  const dims: CSSProperties = { width: px, height: px, ...style };

  if (video) {
    const v = getSofiaVideo("animated");
    if (prefersReducedMotion) {
      return (
        <span className={wrapperClass} style={dims}>
          <img
            src={v.poster.path}
            alt={alt ?? asset.alt}
            width={px}
            height={px}
            loading={effectivePriority === "eager" ? "eager" : "lazy"}
            decoding="async"
            className="h-full w-full object-contain"
          />
        </span>
      );
    }
    return (
      <span className={wrapperClass} style={dims}>
        <video
          src={v.path}
          poster={v.poster.path}
          width={px}
          height={px}
          autoPlay
          muted
          loop
          playsInline
          preload={effectivePriority === "eager" ? "auto" : "metadata"}
          aria-label={alt ?? asset.alt}
          className="h-full w-full object-contain"
        />
      </span>
    );
  }

  const srcSet = buildSrcSet(asset.sources);
  const src = pickFallback(asset.sources, px);

  return (
    <span className={wrapperClass} style={dims}>
      <img
        src={src}
        srcSet={srcSet}
        sizes={`${px}px`}
        alt={alt ?? asset.alt}
        width={px}
        height={px}
        loading={effectivePriority === "eager" ? "eager" : "lazy"}
        {...(effectivePriority === "eager"
          ? ({ fetchpriority: "high" } as unknown as Record<string, string>)
          : {})}
        decoding="async"
        draggable={false}
        className="h-full w-full object-contain select-none"
      />
    </span>
  );
}

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(mq.matches);
    update();
    mq.addEventListener?.("change", update);
    return () => mq.removeEventListener?.("change", update);
  }, []);
  return reduced;
}

export default SofiaVisual;
