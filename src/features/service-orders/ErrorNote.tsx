import { useEffect, useRef, type ReactNode } from "react";

/** Erro da ação: o servidor diz o que houve; a caixa recebe o foco para o leitor de tela anunciar. */
export function ErrorNote({ children, className = "" }: { children: ReactNode; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.focus(); }, []);
  return (
    <div ref={ref} role="alert" tabIndex={-1} className={`space-y-2 rounded-md border border-danger/40 bg-danger/5 p-3 text-sm font-medium text-danger outline-none focus-visible:ring-2 focus-visible:ring-ring ${className}`}>
      {children}
    </div>
  );
}
