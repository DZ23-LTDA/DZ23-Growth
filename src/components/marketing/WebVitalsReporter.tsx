import { useEffect } from "react";

/**
 * Liga a medição de Core Web Vitals depois que a página assumiu.
 *
 * Fica em componente próprio para que a página não precise saber que existe
 * medição, e para que remover a instrumentação seja apagar uma linha.
 */
export function WebVitalsReporter() {
  useEffect(() => {
    let mounted = true;

    void import("@/lib/web-vitals")
      .then(({ medirWebVitals }) => {
        if (mounted) medirWebVitals();
      })
      .catch(() => undefined);

    return () => {
      mounted = false;
    };
  }, []);

  return null;
}
