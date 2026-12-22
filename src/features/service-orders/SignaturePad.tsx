import { Eraser } from "lucide-react";
import { useRef, useState, type PointerEvent } from "react";

import { Button } from "@/components/ui/button";

const WIDTH = 600;
const HEIGHT = 200;

export interface SignaturePadProps {
  /** PNG do traço em base64 puro (sem `data:image/png;base64,`); `null` quando não há traço. */
  onChange: (pngBase64: string | null) => void;
  disabled?: boolean;
}

/**
 * F5-E5 — traço da assinatura no `<canvas>` (dedo, caneta ou mouse). Quem não pode desenhar usa a alternativa por teclado do
 * diálogo de aceite ("Digitar nome como aceite"): o canvas não é a única via. O contexto 2D só é pedido no primeiro traço.
 */
export function SignaturePad({ onChange, disabled = false }: SignaturePadProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const last = useRef<{ x: number; y: number } | null>(null);
  const prepared = useRef(false);
  const stroked = useRef(false);
  const [hasStroke, setHasStroke] = useState(false);

  const pointOf = (event: PointerEvent<HTMLCanvasElement>) => {
    const canvas = event.currentTarget;
    const rect = canvas.getBoundingClientRect();
    const scaleX = rect.width > 0 ? canvas.width / rect.width : 1;
    const scaleY = rect.height > 0 ? canvas.height / rect.height : 1;
    const x = (Number(event.clientX) - rect.left) * scaleX;
    const y = (Number(event.clientY) - rect.top) * scaleY;
    return { x: Number.isFinite(x) ? x : 0, y: Number.isFinite(y) ? y : 0 };
  };

  const context = (): CanvasRenderingContext2D | null => {
    const ctx = canvasRef.current?.getContext("2d") ?? null;
    if (ctx && !prepared.current) {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, WIDTH, HEIGHT);
      ctx.lineWidth = 3;
      ctx.lineCap = "round";
      ctx.strokeStyle = "#111111";
      prepared.current = true;
    }
    return ctx;
  };

  const start = (event: PointerEvent<HTMLCanvasElement>) => {
    if (disabled) return;
    const canvas = event.currentTarget;
    if (typeof canvas.setPointerCapture === "function" && event.pointerId !== undefined) {
      try { canvas.setPointerCapture(event.pointerId); } catch { /* sem captura: o traço segue pelo canvas */ }
    }
    last.current = pointOf(event);
    context();
  };

  const move = (event: PointerEvent<HTMLCanvasElement>) => {
    const from = last.current;
    if (!from || disabled) return;
    const ctx = context();
    const to = pointOf(event);
    if (ctx) {
      ctx.beginPath();
      ctx.moveTo(from.x, from.y);
      ctx.lineTo(to.x, to.y);
      ctx.stroke();
    }
    last.current = to;
    stroked.current = true;
    if (!hasStroke) setHasStroke(true);
  };

  const end = () => {
    if (!last.current) return;
    last.current = null;
    // G-19: o traço que termina depois de travar (envio em andamento) não vira uma assinatura nova.
    if (disabled) return;
    const canvas = canvasRef.current;
    if (!canvas || !stroked.current) return;
    const url = canvas.toDataURL("image/png");
    onChange(url.slice(url.indexOf(",") + 1));
  };

  const clear = () => {
    const ctx = canvasRef.current?.getContext("2d") ?? null;
    ctx?.clearRect(0, 0, WIDTH, HEIGHT);
    prepared.current = false;
    stroked.current = false;
    last.current = null;
    setHasStroke(false);
    onChange(null);
  };

  return (
    <div className="space-y-2">
      <canvas
        ref={canvasRef}
        role="img"
        aria-label="Área para assinar com o dedo ou o mouse"
        width={WIDTH}
        height={HEIGHT}
        className="h-40 w-full touch-none rounded-md border border-input bg-white"
        onPointerDown={start}
        onPointerMove={move}
        onPointerUp={end}
        onPointerCancel={end}
        onPointerLeave={end}
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">Sem tela de toque ou mouse? Escolha &quot;Digitar nome como aceite&quot; acima.</p>
        <Button type="button" size="sm" variant="outline" className="min-h-9" disabled={disabled || !hasStroke} onClick={clear}>
          <Eraser className="mr-1.5 size-4" aria-hidden="true" />
          Limpar traço
        </Button>
      </div>
    </div>
  );
}
