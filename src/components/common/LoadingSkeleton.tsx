import { Skeleton } from "@/components/ui/skeleton";

export function LoadingSkeleton({ compact = false }: { compact?: boolean }) {
  return (
    <div className={compact ? "space-y-3 p-4" : "space-y-4 p-6"} aria-busy="true" aria-label="Carregando conteúdo">
      <Skeleton className="h-8 w-48" />
      <Skeleton className="h-4 w-72" />
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-24 w-full rounded-xl" />
        ))}
      </div>
      <Skeleton className={compact ? "h-32 w-full rounded-xl" : "h-64 w-full rounded-xl"} />
    </div>
  );
}
