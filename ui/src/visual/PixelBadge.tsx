import { useEffect, useRef } from "preact/hooks";
import { getAgentPalette, getCachedSpriteCanvas } from "./sprites.ts";

export interface PixelBadgeProps {
  agentId: string;
  active?: boolean;
  status?: string;
  size?: number;
  theme?: "light" | "dark";
  reduceMotion?: boolean;
}

export function PixelBadge({
  agentId,
  active = false,
  status,
  size = 28,
  theme = "dark",
  reduceMotion = false,
}: PixelBadgeProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pal = getAgentPalette(agentId);

  useEffect(() => {
    const draw = (frame: 0 | 1) => {
      const dst = canvasRef.current;
      if (!dst) return;
      const dpr = Math.min(2, Math.max(1, Math.round(window.devicePixelRatio || 1)));
      const src = getCachedSpriteCanvas(agentId, theme, size, dpr, frame);
      if (dst.width !== src.width || dst.height !== src.height) {
        dst.width = src.width;
        dst.height = src.height;
      }
      const ctx = dst.getContext("2d");
      if (!ctx) return;
      ctx.imageSmoothingEnabled = false;
      ctx.clearRect(0, 0, dst.width, dst.height);
      ctx.drawImage(src, 0, 0);
    };

    draw(0);
    const prefersReduced =
      reduceMotion || (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
    if (!active || prefersReduced) return;

    let frame: 0 | 1 = 0;
    const timer = setInterval(() => {
      if (document.hidden) return;
      frame = frame === 0 ? 1 : 0;
      draw(frame);
    }, 360);
    return () => clearInterval(timer);
  }, [agentId, active, size, theme, reduceMotion]);

  const dotClass =
    status === "running" || status === "cancelling"
      ? "badge-dot active"
      : status === "queued"
        ? "badge-dot queued"
        : status === "cancel_failed" || status === "failed"
          ? "badge-dot danger"
          : status === "timed_out" || status === "interrupted"
            ? "badge-dot warn"
            : "";

  return (
    <span
      class={`pixel-badge ${active ? "is-active" : ""}`}
      style={{ width: `${size}px`, height: `${size}px`, background: pal.bg }}
      aria-hidden="true"
    >
      <canvas ref={canvasRef} style={{ width: `${size - 4}px`, height: `${size - 4}px` }} />
      {dotClass ? <i class={dotClass} /> : null}
    </span>
  );
}
