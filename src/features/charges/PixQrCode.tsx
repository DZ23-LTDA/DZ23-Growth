import { useMemo } from "react";

import { cn } from "@/lib/utils";

import { qrMatrix } from "./qr";

export interface PixQrCodeProps {
  /** O "Pix copia e cola" (ou o código de autorização do Pix Automático). */
  value: string;
  /** Lado, em pixels, quando a tela tem espaço; em tela estreita encolhe (`max-w-full`). */
  size?: number;
  label?: string;
  className?: string;
}

const QUIET_ZONE = 4;

/** Uma linha de módulos escuros vira um retângulo só (o desenho fica pequeno mesmo no QR grande). */
function pathOf(matrix: readonly (readonly boolean[])[]): string {
  const parts: string[] = [];
  matrix.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      if (!row[x]) {
        x += 1;
        continue;
      }
      let end = x;
      while (end < row.length && row[end]) end += 1;
      parts.push(`M${x + QUIET_ZONE} ${y + QUIET_ZONE}h${end - x}v1h-${end - x}z`);
      x = end;
    }
  });
  return parts.join("");
}

/**
 * F3-I4 — QR Code do Pix desenhado no navegador (sem serviço de terceiros: o código não sai da máquina).
 * Sempre preto sobre branco, com a faixa em branco da norma, mesmo no tema escuro (leitor de banco exige).
 * Se o texto não cabe num QR (muito raro), não desenha nada: a tela já tem o "copia e cola".
 */
export function PixQrCode({ value, size = 192, label = "QR Code do Pix", className }: PixQrCodeProps) {
  const matrix = useMemo(() => qrMatrix(value), [value]);
  if (!matrix) return null;
  const total = matrix.length + QUIET_ZONE * 2;
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${total} ${total}`}
      width={size}
      height={size}
      shapeRendering="crispEdges"
      className={cn("h-auto max-w-full rounded-md border border-border", className)}
    >
      <rect width={total} height={total} fill="white" />
      <path d={pathOf(matrix)} fill="black" />
    </svg>
  );
}
