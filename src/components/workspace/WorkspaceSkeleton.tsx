export function WorkspaceSkeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="space-y-1 px-2">
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="h-6 animate-pulse rounded bg-sidebar-accent/40" />
      ))}
    </div>
  );
}
