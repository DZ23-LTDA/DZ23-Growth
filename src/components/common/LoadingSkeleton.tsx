import { Skeleton } from "@/components/ui/skeleton";

/**
 * Esqueleto de tela enquanto o pedaço da rota carrega (fallback dos `Suspense` de rota).
 *
 * F1-FIX8 item 4: antes era só um bloco cinza sem texto nem papel, e o `main` parecia vazio para
 * leitor de tela. Agora a área fica `aria-busy` e há uma região `role="status"` que diz o que está
 * acontecendo. As barras são `aria-hidden`: decoração, não conteúdo. Mesmo padrão do
 * `ScreenState kind="loading"` (F1-FIX1): a região viva não carrega `aria-busy`, que seguraria o anúncio.
 */
export function LoadingSkeleton({ compact = false, label = "Carregando a tela…" }: { compact?: boolean; label?: string }) {
  return (
    <div className={compact ? "space-y-3 p-4" : "space-y-4 p-6"} aria-busy="true">
      <div role="status" aria-live="polite">
        <span className="sr-only">{label}</span>
      </div>
      <div className={compact ? "space-y-3" : "space-y-4"} aria-hidden="true">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-4 w-72" />
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-24 w-full rounded-xl" />
          ))}
        </div>
        <Skeleton className={compact ? "h-32 w-full rounded-xl" : "h-64 w-full rounded-xl"} />
      </div>
    </div>
  );
}
