import { useMemo, useState } from "react";
import { toast } from "sonner";
import { useCompanyZone } from "@/contexts/company-zone";
import { formatInstant } from "@/lib/instante";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useApiLogs, useClearApiLogs } from "@/services/hooks/useDeveloper";

export function LogsTab() {
  const companyZone = useCompanyZone();
  const { data: logs = [] } = useApiLogs();
  const clear = useClearApiLogs();
  const [type, setType] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<string>("all");

  const filtered = useMemo(() => logs.filter((l) =>
    (type === "all" || l.type === type) &&
    (statusFilter === "all" ||
      (statusFilter === "ok" ? l.status < 400 : l.status >= 400))
  ), [logs, type, statusFilter]);

  function exportCsv() {
    const head = ["createdAt", "type", "method", "endpoint", "status", "latencyMs", "environment"];
    const csv = [head.join(","), ...filtered.map((l) =>
      head.map((k) => JSON.stringify(String((l as unknown as Record<string, unknown>)[k] ?? ""))).join(","),
    )].join("\n");
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = url; a.download = "api-logs.csv"; a.click();
    URL.revokeObjectURL(url);
    toast.success("CSV exportado");
  }

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
        <CardTitle>Registros</CardTitle>
        <div className="flex flex-wrap gap-2">
          <Select value={type} onValueChange={setType}>
            <SelectTrigger className="w-36" aria-label="Filtrar por tipo"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Todos os tipos</SelectItem>
              <SelectItem value="request">Request</SelectItem>
              <SelectItem value="webhook">Webhook</SelectItem>
              <SelectItem value="auth">Auth</SelectItem>
              <SelectItem value="error">Erro</SelectItem>
            </SelectContent>
          </Select>
          <Select value={statusFilter} onValueChange={setStatusFilter}>
            <SelectTrigger className="w-32" aria-label="Filtrar por resultado"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Todos status</SelectItem>
              <SelectItem value="ok">2xx/3xx</SelectItem>
              <SelectItem value="err">4xx/5xx</SelectItem>
            </SelectContent>
          </Select>
          <Button size="sm" variant="outline" onClick={exportCsv}>Exportar CSV</Button>
          <Button
            size="sm"
            variant="outline"
            disabled={clear.isPending || logs.length === 0}
            onClick={() => {
              if (confirm("Limpar todos os logs de entrega desta empresa? Esta ação ficará registrada na auditoria.")) {
                clear.mutate(undefined, {
                  onSuccess: (deleted) => toast.success(deleted > 0 ? `${deleted} log(s) removido(s)` : "Nenhum log para remover"),
                  onError: (error) => toast.error(error instanceof Error ? error.message : "Não foi possível limpar os logs"),
                });
              }
            }}
          >
            {clear.isPending ? "Limpando..." : "Limpar"}
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        {filtered.length === 0 ? (
          <div className="rounded-md border border-dashed p-8 text-center text-sm text-muted-foreground">Nenhum log.</div>
        ) : (
          <Table>
            <TableHeader><TableRow>
              <TableHead>Data</TableHead><TableHead>Tipo</TableHead><TableHead>Método</TableHead>
              <TableHead>Endpoint</TableHead><TableHead>Status</TableHead><TableHead>Latência</TableHead>
            </TableRow></TableHeader>
            <TableBody>
              {filtered.slice(0, 100).map((l) => (
                <TableRow key={l.id}>
                  <TableCell className="text-xs">{formatInstant(l.createdAt, companyZone, "completo")}</TableCell>
                  <TableCell><Badge variant="outline">{l.type}</Badge></TableCell>
                  <TableCell className="text-xs">{l.method ?? "—"}</TableCell>
                  <TableCell className="max-w-[280px] truncate text-xs"><code>{l.endpoint}</code></TableCell>
                  <TableCell><Badge variant={l.status >= 400 ? "destructive" : "default"}>{l.status || "—"}</Badge></TableCell>
                  <TableCell className="text-xs">{l.latencyMs}ms</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}
