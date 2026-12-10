import { useLayoutEffect, useState, type RefObject } from "react";

/**
 * Largura do contêiner do gráfico. Mede antes de pintar e acompanha o redimensionamento; sem medida (testes, sem layout) fica
 * em `fallback`. Evita o `ResponsiveContainer`, que reclama de tamanho zero fora de um navegador de verdade.
 */
export function useChartWidth(ref: RefObject<HTMLElement | null>, fallback = 640): number {
  const [width, setWidth] = useState(fallback);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return undefined;
    const measure = () => {
      const next = Math.floor(element.getBoundingClientRect().width);
      if (next > 0) setWidth(next);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}
